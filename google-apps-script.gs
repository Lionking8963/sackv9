/**
 * SacTrack — Google Apps Script (backend tableur)
 * =================================================================
 * Reçoit les événements de l'app SacTrack (PWA) et les consigne dans
 * Google Sheets. Robuste : verrou anti-concurrence, anti-doublons (EID),
 * création + alignement auto des feuilles, dates formatées, Dashboard
 * calculé proprement (pas de formules « spill » fragiles).
 *
 * INSTALLATION / MISE À JOUR (important après ce changement) :
 *   1. Google Sheets de SacTrack > Extensions > Apps Script.
 *   2. Colle ce code (remplace TOUT), Enregistre (💾).
 *   3. Exécute une fois la fonction "setup" (autorise l'accès Google).
 *      -> recrée les feuilles propres + le Dashboard + les graphiques.
 *   4. Déployer > Gérer les déploiements > (crayon) > Nouvelle version.
 *      (sinon l'ancienne version du code reste servie sur la même URL)
 *   5. Dans l'app : ⚙️ > « 🧪 Tester la connexion » -> ✓.
 *
 * Conseil : si ta feuille contient déjà de vieilles données mal rangées,
 * lance "resetData_" (menu SacTrack > Réinitialiser) pour repartir propre.
 *
 * FEUILLES :
 *   - "Dashboard"     : synthèse + 2 graphiques (régions, activité 24h)
 *   - "Sacs"          : journal brut (load / unload / label_added / delete)
 *   - "Stats"         : snapshots envoyés depuis l'écran 📊
 *   - "Stats_Horaire" : détail chargé/déchargé par heure (par snapshot)
 */

// ── Noms de feuilles ─────────────────────────────────────────────
var SHEET_DASH    = 'Dashboard';
var SHEET_SACS    = 'Sacs';
var SHEET_STATS   = 'Stats';
var SHEET_HORAIRE = 'Stats_Horaire';

// ── En-têtes (l'EID est toujours la DERNIÈRE colonne) ────────────
var HEAD_SACS = ['Date/Heure', 'Événement', 'BagID', 'Région', 'Couleur',
                 'Mur', 'Étiquette', 'Appareil', 'Statut', 'Reçu le', 'EID'];
var HEAD_STATS = ['Date/Heure', 'Appareil', 'En stock', 'Chargés 24h',
                  'Déchargés 24h', 'Chargés 3j', 'Déchargés 3j',
                  'Heure de pointe', 'Pic chargés/h', 'Répartition régions', 'EID'];
var HEAD_HORAIRE = ['Date/Heure', 'Appareil', 'Heure', 'Chargés', 'Déchargés'];

var DATE_FMT = 'dd/mm/yyyy hh:mm:ss';
var MAX_REGIONS = 20;     // lignes réservées au tableau régions du Dashboard
var DASH_REGION_ROW = 14; // 1re ligne de données régions
var DASH_HOUR_ROW = 14;   // 1re ligne de données horaires (colonnes E..G)
var TZ = Session.getScriptTimeZone() || 'Europe/Paris';

// ═══════════════════════════════════════════════════════════════
//  POINT D'ENTRÉE HTTP
// ═══════════════════════════════════════════════════════════════
function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) return json({ ok: false, error: 'no_body' });
    var data = JSON.parse(e.postData.contents);

    if (data.test === true) {
      return json({ ok: true, message: 'SacTrack connecté', time: now_() });
    }
    if (data.action === 'reset') {
      return withLock_(function () { resetData_(); return json({ ok: true, message: 'reset' }); });
    }
    if (data.events && data.events.length) {
      return withLock_(function () {
        var res = processEvents_(data.events);
        return json({ ok: true, processed: res.added, skipped: res.skipped });
      });
    }
    return json({ ok: true, message: 'rien à traiter' });
  } catch (err) {
    return json({ ok: false, error: String(err) });
  }
}

function doGet() { return json({ ok: true, message: 'SacTrack API active. POST attendu.' }); }

// ═══════════════════════════════════════════════════════════════
//  TRAITEMENT DES ÉVÉNEMENTS (avec déduplication par EID)
// ═══════════════════════════════════════════════════════════════
function processEvents_(events) {
  var shSacs    = ensureSheet_(SHEET_SACS, HEAD_SACS);
  var shStats   = ensureSheet_(SHEET_STATS, HEAD_STATS);
  var shHoraire = ensureSheet_(SHEET_HORAIRE, HEAD_HORAIRE);

  var seenSacs  = readEidSet_(shSacs, HEAD_SACS.length);
  var seenStats = readEidSet_(shStats, HEAD_STATS.length);

  var sacsRows = [], statsRows = [], horaireRows = [];
  var added = 0, skipped = 0;

  for (var i = 0; i < events.length; i++) {
    var ev = events[i] || {};
    var type = ev.event || '';
    var eid = ev._eid || (type + '|' + (ev.bagId != null ? ev.bagId : '') + '|' + (ev.timestamp || ''));

    if (type === 'stats_snapshot') {
      if (seenStats[eid]) { skipped++; continue; }
      seenStats[eid] = true;
      var when = toDate_(ev.timestamp);
      var perRegion = (ev.regionBreakdown && ev.regionBreakdown.length)
        ? ev.regionBreakdown.map(function (r) { return r.name + ':' + (r.count || 0); }).join(', ')
        : '';
      statsRows.push([when, ev.device || '', num_(ev.totalBags), num_(ev.loads24h), num_(ev.unloads24h),
                      num_(ev.loads3d), num_(ev.unloads3d), ev.peakHour || '', num_(ev.peakLoads), perRegion, eid]);
      var lph = ev.loadsPerHour || [], uph = ev.unloadsPerHour || [];
      for (var h = 0; h < 24; h++) {
        if ((lph[h] || 0) === 0 && (uph[h] || 0) === 0) continue;
        horaireRows.push([when, ev.device || '', (h + 1) + 'h/24', num_(lph[h]), num_(uph[h])]);
      }
      added++;
    } else {
      if (seenSacs[eid]) { skipped++; continue; }
      seenSacs[eid] = true;
      sacsRows.push([
        toDate_(ev.timestamp), type,
        ev.bagId != null ? ev.bagId : '',
        ev.regionName || '', ev.regionColor || '',
        ev.wall != null ? ev.wall : (ev.wallNumber != null ? ev.wallNumber : ''),
        ev.hasLabel ? 'oui' : 'non',
        ev.device || '', ev.status || 'valid',
        toDate_(ev.eventTime || ev.timestamp || Date.now()), eid
      ]);
      added++;
    }
  }

  if (sacsRows.length)    appendRows_(shSacs, sacsRows);
  if (statsRows.length)   appendRows_(shStats, statsRows);
  if (horaireRows.length) appendRows_(shHoraire, horaireRows);

  refreshDashboard_(); // recalcule la synthèse (valeurs propres, pas de spill)
  return { added: added, skipped: skipped };
}

// ═══════════════════════════════════════════════════════════════
//  FEUILLES
// ═══════════════════════════════════════════════════════════════
function ensureSheet_(name, headers) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(name) || ss.insertSheet(name);
  // En-tête toujours réaligné (corrige les colonnes mal rangées)
  sh.getRange(1, 1, 1, headers.length).setValues([headers])
    .setFontWeight('bold').setBackground('#1e293b').setFontColor('#ffffff');
  sh.setFrozenRows(1);
  // Format date sur les colonnes de dates
  if (name === SHEET_SACS) {
    sh.getRange('A2:A').setNumberFormat(DATE_FMT);
    sh.getRange('J2:J').setNumberFormat(DATE_FMT);
  } else if (name === SHEET_STATS) {
    sh.getRange('A2:A').setNumberFormat(DATE_FMT);
  } else if (name === SHEET_HORAIRE) {
    sh.getRange('A2:A').setNumberFormat(DATE_FMT);
  }
  return sh;
}

function appendRows_(sh, rows) {
  var start = sh.getLastRow() + 1;
  sh.getRange(start, 1, rows.length, rows[0].length).setValues(rows);
}

// Lit la colonne EID (dernière) en un Set { eid: true }
function readEidSet_(sh, colCount) {
  var set = {};
  var last = sh.getLastRow();
  if (last < 2) return set;
  var vals = sh.getRange(2, colCount, last - 1, 1).getValues();
  for (var i = 0; i < vals.length; i++) {
    var v = vals[i][0];
    if (v !== '' && v != null) set[v] = true;
  }
  return set;
}

function resetData_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  [[SHEET_SACS, HEAD_SACS], [SHEET_STATS, HEAD_STATS], [SHEET_HORAIRE, HEAD_HORAIRE]].forEach(function (p) {
    var sh = ensureSheet_(p[0], p[1]);
    if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).clearContent();
  });
  refreshDashboard_();
  try { SpreadsheetApp.getActiveSpreadsheet().toast('Données réinitialisées ✅'); } catch (e) {}
}

// ═══════════════════════════════════════════════════════════════
//  DASHBOARD (valeurs calculées côté serveur → jamais de #REF)
// ═══════════════════════════════════════════════════════════════
function ensureDashboard_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SHEET_DASH);
  if (!sh) sh = ss.insertSheet(SHEET_DASH, 0);
  sh.clear();
  // Titre + KPIs (COUNTIF simples : robustes, jamais d'erreur de spill)
  sh.getRange('A1').setValue('📊 SacTrack — Tableau de bord').setFontSize(16).setFontWeight('bold');
  sh.getRange('A2').setFormula('="MAJ : "&TEXT(NOW(),"dd/mm/yyyy hh:mm")').setFontColor('#64748b');

  var kpi = [
    ['Indicateur', 'Valeur'],
    ['Total chargements',   '=COUNTIF(Sacs!B:B,"load")'],
    ['Total déchargements', '=COUNTIF(Sacs!B:B,"unload")'],
    ['Suppressions',        '=COUNTIF(Sacs!B:B,"delete")'],
    ['Étiquettes ajoutées', '=COUNTIF(Sacs!B:B,"label_added")'],
    ['En stock (estimé)',   '=COUNTIF(Sacs!B:B,"load")-COUNTIF(Sacs!B:B,"unload")-COUNTIF(Sacs!B:B,"delete")']
  ];
  sh.getRange(4, 1, kpi.length, 2).setValues(kpi);
  sh.getRange(4, 1, 1, 2).setFontWeight('bold').setBackground('#1e293b').setFontColor('#ffffff');
  sh.getRange(5, 2, kpi.length - 1, 1).setFontWeight('bold');

  // En-têtes des deux tableaux de données (régions à gauche, horaire à droite)
  sh.getRange(DASH_REGION_ROW - 1, 1).setValue('Stock par région').setFontWeight('bold');
  sh.getRange(DASH_REGION_ROW, 1, 1, 2).setValues([['Région', 'En stock']])
    .setFontWeight('bold').setBackground('#1e293b').setFontColor('#ffffff');
  sh.getRange(DASH_HOUR_ROW - 1, 5).setValue('Activité — dernières 24h').setFontWeight('bold');
  sh.getRange(DASH_HOUR_ROW, 5, 1, 3).setValues([['Heure', 'Chargés', 'Déchargés']])
    .setFontWeight('bold').setBackground('#1e293b').setFontColor('#ffffff');

  sh.setColumnWidth(1, 200); sh.setColumnWidth(2, 110);
  sh.setColumnWidth(5, 80); sh.setColumnWidth(6, 90); sh.setColumnWidth(7, 100);

  buildCharts_(sh);
  refreshDashboard_();
}

function buildCharts_(sh) {
  // Supprime d'éventuels graphiques existants pour éviter les doublons
  sh.getCharts().forEach(function (c) { sh.removeChart(c); });

  var regionRange = sh.getRange(DASH_REGION_ROW, 1, MAX_REGIONS + 1, 2); // entête + 20 lignes
  var regionChart = sh.newChart().asColumnChart()
    .addRange(regionRange)
    .setNumHeaders(1)
    .setPosition(4, 9, 0, 0)
    .setOption('title', 'Stock par région')
    .setOption('legend', { position: 'none' })
    .setOption('width', 460).setOption('height', 260)
    .build();
  sh.insertChart(regionChart);

  var hourRange = sh.getRange(DASH_HOUR_ROW, 5, 25, 3); // entête + 24 heures
  var hourChart = sh.newChart().asColumnChart()
    .addRange(hourRange)
    .setNumHeaders(1)
    .setStacked()
    .setPosition(20, 9, 0, 0)
    .setOption('title', 'Chargés / déchargés par heure (24h)')
    .setOption('width', 460).setOption('height', 260)
    .build();
  sh.insertChart(hourChart);
}

// Recalcule les valeurs : noms de régions + table horaire (en valeurs, pas en formules)
function refreshDashboard_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SHEET_DASH);
  if (!sh || sh.getRange('A1').getValue() === '') { ensureDashboard_(); return; }

  var shSacs = ss.getSheetByName(SHEET_SACS);
  var data = (shSacs && shSacs.getLastRow() > 1)
    ? shSacs.getRange(2, 1, shSacs.getLastRow() - 1, HEAD_SACS.length).getValues()
    : [];

  // ── Régions : stock net (load - unload - delete) ──
  var net = {}, order = [];
  for (var i = 0; i < data.length; i++) {
    var evType = data[i][1], region = data[i][3];
    if (!region) continue;
    if (!(region in net)) { net[region] = 0; order.push(region); }
    if (evType === 'load') net[region]++;
    else if (evType === 'unload' || evType === 'delete') net[region]--;
  }
  order.sort(function (a, b) { return net[b] - net[a]; });
  var regionOut = [];
  for (var r = 0; r < MAX_REGIONS; r++) {
    if (r < order.length) regionOut.push([order[r], Math.max(0, net[order[r]])]);
    else regionOut.push(['', '']);
  }
  sh.getRange(DASH_REGION_ROW + 1, 1, MAX_REGIONS, 2).setValues(regionOut);

  // ── Activité par heure (24 dernières heures) ──
  var now = new Date();
  var loadsH = new Array(24), unloadsH = new Array(24), labels = new Array(24);
  for (var k = 0; k < 24; k++) { loadsH[k] = 0; unloadsH[k] = 0; }
  var since = now.getTime() - 24 * 3600 * 1000;
  for (var j = 0; j < data.length; j++) {
    var d = data[j][0];
    var t = (d instanceof Date) ? d.getTime() : new Date(d).getTime();
    if (isNaN(t) || t < since) continue;
    var bucket = 23 - Math.floor((now.getTime() - t) / (3600 * 1000));
    if (bucket < 0 || bucket > 23) continue;
    if (data[j][1] === 'load') loadsH[bucket]++;
    else if (data[j][1] === 'unload') unloadsH[bucket]++;
  }
  var hourOut = [];
  for (var b = 0; b < 24; b++) {
    var hourDate = new Date(now.getTime() - (23 - b) * 3600 * 1000);
    labels[b] = Utilities.formatDate(hourDate, TZ, 'HH') + 'h';
    hourOut.push([labels[b], loadsH[b], unloadsH[b]]);
  }
  sh.getRange(DASH_HOUR_ROW + 1, 5, 24, 3).setValues(hourOut);
}

// ═══════════════════════════════════════════════════════════════
//  OUTILS
// ═══════════════════════════════════════════════════════════════
function withLock_(fn) {
  var lock = LockService.getScriptLock();
  try { lock.waitLock(25000); } catch (e) { return json({ ok: false, error: 'busy' }); }
  try { return fn(); } finally { lock.releaseLock(); }
}
function toDate_(ms) { var n = Number(ms); return (!n || isNaN(n)) ? new Date() : new Date(n); }
function num_(v) { var n = Number(v); return isNaN(n) ? 0 : n; }
function now_() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'); }
function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ═══════════════════════════════════════════════════════════════
//  SETUP / MENU
// ═══════════════════════════════════════════════════════════════
function setup() {
  ensureSheet_(SHEET_SACS, HEAD_SACS);
  ensureSheet_(SHEET_STATS, HEAD_STATS);
  ensureSheet_(SHEET_HORAIRE, HEAD_HORAIRE);
  ensureDashboard_();
  try { SpreadsheetApp.getActiveSpreadsheet().toast('SacTrack prêt ✅'); } catch (e) {}
}
function onOpen() {
  SpreadsheetApp.getUi().createMenu('SacTrack')
    .addItem('⚙️ Initialiser / réparer', 'setup')
    .addItem('🔄 Rafraîchir le dashboard', 'refreshDashboard_')
    .addItem('🗑️ Réinitialiser les données', 'resetData_')
    .addToUi();
}
