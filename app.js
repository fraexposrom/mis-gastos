/* Mis Gastos — versión para GitHub Pages.
   Los datos viven en gastos.json de un repositorio privado de GitHub (mis-gastos-datos).
   Sin conexión se guardan en el dispositivo y se suben en cuanto vuelve la red. */
'use strict';

/* ---------- Almacén: GitHub con copia en el dispositivo ---------- */
const ARCHIVO = 'gastos.json';
const LS = {items:'mg_items', ajustes:'mg_ajustes', sha:'mg_sha', cfg:'mg_cfg', sucio:'mg_sucio'};
function leerLS(k, def){ try{ const v = localStorage.getItem(k); return v == null ? def : JSON.parse(v); }catch(e){ return def; } }
function escribirLS(k, v){ try{ localStorage.setItem(k, JSON.stringify(v)); }catch(e){ /* lleno o bloqueado */ } }
const ahora = () => new Date().toISOString();

function aB64(txt){
  const bytes = new TextEncoder().encode(txt); let bin = '';
  for(let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function deB64(b64){
  const bin = atob(b64.replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}

function makeStore(onChange, onError){
  const S = {items:{}, settings:{}, mode:'local', ready:true, cached:false, estado:'local', error:null, cfg:null};
  let todos = leerLS(LS.items, {});      // id → gasto (los borrados quedan marcados para que el borrado llegue a los demás dispositivos)
  let ajustes = leerLS(LS.ajustes, {});  // presupuesto, ingresos, avisos vistos
  let sha = leerLS(LS.sha, null);
  let sucio = leerLS(LS.sucio, false);
  let cfg = leerLS(LS.cfg, null);
  let timer = null, cadena = Promise.resolve(), girando = false;

  function guardarLocal(){ escribirLS(LS.items, todos); escribirLS(LS.ajustes, ajustes); escribirLS(LS.sha, sha); escribirLS(LS.sucio, sucio); }
  function refrescar(){
    const vis = {};
    for(const id in todos){ const v = todos[id]; if(v && !v.borrado) vis[id] = v; }
    S.items = vis; S.settings = Object.assign({}, ajustes); S.cfg = cfg;
    S.mode = cfg ? 'github' : 'local';
    S.estado = !cfg ? 'local' : girando ? 'girando' : S.error ? 'error' : !navigator.onLine ? (sucio ? 'offline-pend' : 'offline') : sucio ? 'pend' : 'ok';
  }
  function cambio(){ refrescar(); onChange(); }

  async function gh(ruta, opt = {}, c = cfg){
    return fetch('https://api.github.com/repos/' + encodeURIComponent(c.owner) + '/' + encodeURIComponent(c.repo) + ruta, Object.assign({}, opt, {
      cache: 'no-store',
      headers: Object.assign({Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + c.token, 'X-GitHub-Api-Version': '2022-11-28'},
        opt.body ? {'Content-Type': 'application/json'} : {})
    }));
  }
  async function bajar(c = cfg){
    const r = await gh('/contents/' + ARCHIVO, {}, c);
    if(r.status === 404){
      const repo = await gh('', {}, c);
      if(repo.status === 404) throw new Error('No encuentro el repositorio, o el token no tiene acceso a él.');
      if(repo.status === 401) throw new Error('El token no es válido o ha caducado.');
      return {items: {}, ajustes: {}, sha: null};
    }
    if(r.status === 401) throw new Error('El token no es válido o ha caducado.');
    if(r.status === 403) throw new Error('El token no tiene permiso para leer el repositorio.');
    if(!r.ok) throw new Error('GitHub respondió ' + r.status + '.');
    const j = await r.json();
    let texto;
    if(j.encoding === 'base64' && j.content) texto = deB64(j.content);
    else { // archivos de más de 1 MB
      const b = await gh('/git/blobs/' + j.sha, {}, c);
      if(!b.ok) throw new Error('GitHub respondió ' + b.status + '.');
      texto = deB64((await b.json()).content);
    }
    let d;
    try{ d = JSON.parse(texto || '{}'); }catch(e){ throw new Error(ARCHIVO + ' no es un JSON válido. Revísalo en GitHub.'); }
    const lista = Array.isArray(d) ? d : (d.items || []);
    const items = {};
    lista.forEach(i => { if(i && i.id){ if(!i.actualizado) i.actualizado = i.creadoISO || '1970-01-01T00:00:00Z'; items[i.id] = i; } });
    return {items, ajustes: (d && d.ajustes) || {}, sha: j.sha};
  }
  function unir(a, b){ // por cada gasto gana la versión cambiada más tarde
    const o = Object.assign({}, a);
    for(const id in b){ const x = o[id], y = b[id]; if(!x || (y.actualizado || '') > (x.actualizado || '')) o[id] = y; }
    return o;
  }
  const ordenados = m => Object.values(m).sort((a, b) => (a.fecha || '').localeCompare(b.fecha || '') || (a.creado || 0) - (b.creado || 0) || String(a.id).localeCompare(String(b.id)));
  const huella = (items, aj) => JSON.stringify([ordenados(items), aj]);

  async function sincronizarYa(){
    if(!cfg || !navigator.onLine){ cambio(); return; }
    girando = true; cambio();
    try{
      for(let intento = 0; intento < 4; intento++){
        const remoto = await bajar();
        const antes = huella(todos, ajustes);
        todos = unir(remoto.items, todos);
        if((remoto.ajustes.actualizado || '') > (ajustes.actualizado || '')) ajustes = remoto.ajustes;
        sha = remoto.sha;
        const hayQueSubir = sucio || remoto.sha === null || huella(remoto.items, remoto.ajustes) !== huella(todos, ajustes);
        if(!hayQueSubir){ sucio = false; guardarLocal(); if(antes !== huella(todos, ajustes)) cambio(); break; }
        const cuerpo = {version: 1, actualizado: ahora(), ajustes, items: ordenados(todos)};
        const r = await gh('/contents/' + ARCHIVO, {method: 'PUT', body: JSON.stringify(Object.assign({
          message: (cfg.nombre || 'Mis Gastos') + ': actualiza los gastos',
          content: aB64(JSON.stringify(cuerpo, null, 1) + '\n')
        }, sha ? {sha} : {}))});
        if(r.status === 409 || r.status === 422) continue; // otro dispositivo guardó a la vez: se vuelve a unir
        if(r.status === 401) throw new Error('El token no es válido o ha caducado.');
        if(r.status === 403 || r.status === 404) throw new Error('El token no tiene permiso de escritura (Contents: Read and write).');
        if(!r.ok) throw new Error('GitHub respondió ' + r.status + ' al guardar.');
        sha = (await r.json()).content.sha; sucio = false; guardarLocal(); break;
      }
      S.error = null;
    }catch(e){
      S.error = (e && e.message) || 'Sin conexión con GitHub.';
    }
    girando = false; cambio();
  }
  function sincronizar(){ cadena = cadena.then(sincronizarYa).catch(() => {}); return cadena; }
  function programar(){ clearTimeout(timer); timer = setTimeout(sincronizar, 900); }

  function put(id, obj){ todos[id] = Object.assign({}, obj, {id, actualizado: ahora()}); sucio = true; guardarLocal(); cambio(); programar(); }
  function putMany(list){ const t = ahora(); list.forEach(o => { todos[o.id] = Object.assign({}, o, {actualizado: t}); }); sucio = true; guardarLocal(); cambio(); programar(); }
  function remove(id){ if(!todos[id]) return; todos[id] = Object.assign({}, todos[id], {borrado: true, actualizado: ahora()}); sucio = true; guardarLocal(); cambio(); programar(); }
  function restore(id){ if(!todos[id]) return; const v = Object.assign({}, todos[id], {actualizado: ahora()}); delete v.borrado; todos[id] = v; sucio = true; guardarLocal(); cambio(); programar(); }
  const has = id => !!todos[id];
  // Añade solo lo que no existe (ni borrado). Con fecha antigua para que cualquier cambio o borrado hecho en otro dispositivo gane.
  function ensureMany(list){
    let n = 0;
    list.forEach(o => { if(!todos[o.id]){ todos[o.id] = Object.assign({}, o, {actualizado: '2000-01-01T00:00:00.000Z'}); n++; } });
    if(n){ sucio = true; guardarLocal(); cambio(); programar(); }
    return n;
  }
  function setSettings(patch){ ajustes = Object.assign({}, ajustes, patch, {actualizado: ahora()}); sucio = true; guardarLocal(); cambio(); programar(); }

  async function conectar(nuevo){
    await bajar(nuevo); // comprueba usuario, repositorio y token antes de guardar nada
    cfg = nuevo; escribirLS(LS.cfg, cfg); S.error = null; sha = null;
    if(Object.keys(todos).length) sucio = true; // lo que había en este dispositivo se suma al repositorio
    guardarLocal(); await sincronizar();
    if(S.error) throw new Error(S.error);
  }
  function desconectar(){
    cfg = null; S.error = null; sha = null; sucio = false;
    try{ localStorage.removeItem(LS.cfg); }catch(e){}
    guardarLocal(); cambio();
  }
  function start(){
    refrescar(); onChange();
    addEventListener('online', () => sincronizar());
    addEventListener('offline', () => cambio());
    document.addEventListener('visibilitychange', () => { if(document.visibilityState === 'visible') sincronizar(); });
    sincronizar();
  }
  const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 9));
  return {S, start, put, putMany, remove, restore, has, ensureMany, setSettings, newId, conectar, desconectar, sincronizar};
}


/* ---------- Catálogos ---------- */
const DEF_CATS = [
  ['super','Supermercado'],['fuera','Comer fuera'],['transporte','Transporte'],['casa','Casa y facturas'],
  ['ocio','Ocio'],['salud','Salud'],['ropa','Ropa'],['subs','Suscripciones'],['otros','Otros']
];
const ING_CATS = [['nomina','Nómina'],['extra','Paga extra'],['trabajos','Trabajos y ventas'],['devol','Devoluciones'],['otros_ing','Otros ingresos']];
const ING_NAME = Object.fromEntries(ING_CATS);
const PAGOS = [['tarjeta','Tarjeta'],['efectivo','Efectivo'],['bizum','Bizum'],['transf','Transferencia'],['domic','Domiciliación']];
const PAGO_NAME = Object.fromEntries(PAGOS);

const eur = new Intl.NumberFormat('es-ES', {style:'currency', currency:'EUR'});
const eur0 = new Intl.NumberFormat('es-ES', {style:'currency', currency:'EUR', maximumFractionDigits:0});
const $ = id => document.getElementById(id);
const pad = n => String(n).padStart(2,'0');
const iso = d => d.getFullYear() + '-' + pad(d.getMonth()+1) + '-' + pad(d.getDate());
const ymOf = (y, m) => y + '-' + pad(m + 1);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const monthLong = (y, m) => new Date(y, m, 1).toLocaleDateString('es-ES', {month:'long'});
const monthYear = (y, m) => new Date(y, m, 1).toLocaleDateString('es-ES', {month:'long', year:'numeric'});
const pct = n => Math.round(n) + ' %';
const cap = t => t.charAt(0).toUpperCase() + t.slice(1);
const norm = t => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
let today = new Date();
let TY = today.getFullYear(), TM = today.getMonth();
const ymParts = ym => { const [y, m] = ym.split('-').map(Number); return [y, m - 1]; };
const ymLabel = ym => { const [y, m] = ymParts(ym); return monthYear(y, m); };
let view = {y: TY, m: TM};
let isDemo = false;

function parseAmount(s){
  s = String(s == null ? '' : s).trim().replace(/\s|€/g,'');
  if(s === '') return NaN;
  const neg = /^-/.test(s); s = s.replace(/^[-+]/, '');
  s = s.replace(/[.,]$/, '');
  if(s.includes(',')) s = s.replace(/\./g, '').replace(/,(?=[^,]*$)/, '.').replace(/,/g, '');   // 1.234,56 → coma decimal
  else if(/^\d{1,3}(\.\d{3})+$/.test(s) && !/^0\./.test(s)) s = s.replace(/\./g, '');          // 1.200 → miles
  const n = Number(s);
  return /^\d*\.?\d+$/.test(s) && isFinite(n) ? Math.round((neg ? -n : n) * 100) / 100 : NaN;
}
const amtStr = n => n ? String(n).replace('.', ',') : '';

/* ---------- Avisos ---------- */
function toast(msg, accion){
  const t = $('toast'); $('toastTxt').textContent = msg;
  const b = $('toastBtn');
  if(accion){ b.hidden = false; b.textContent = accion.label; b.onclick = () => { t.hidden = true; accion.fn(); }; }
  else { b.hidden = true; b.onclick = null; }
  t.hidden = false; clearTimeout(toast.t);
  toast.t = setTimeout(() => t.hidden = true, accion ? 6000 : 3200);
}

const ESTADOS = {local:'Solo en este dispositivo · conectar', girando:'Sincronizando…', error:'Error al sincronizar', offline:'Sin conexión', 'offline-pend':'Sin conexión · pendiente de subir', pend:'Pendiente de subir', ok:'Guardado en GitHub'};
const store = makeStore(render, toast);

/* ---------- Ejemplo ---------- */
function demoItems(){
  const y = TY, m = TM, d = today.getDate();
  const day = k => iso(new Date(y, m, Math.max(1, d - k)));
  const p = new Date(y, m - 1, 1), pm = ymOf(p.getFullYear(), p.getMonth());
  const rows = [
    [0,'gasto','super',42.35,'Mercadona','tarjeta'],[0,'gasto','transporte',1.5,'Metro','tarjeta'],[1,'gasto','fuera',18.9,'Menú del día','tarjeta'],
    [2,'gasto','subs',12.99,'Spotify Familiar','domic'],[3,'gasto','casa',64.2,'Factura de la luz','domic'],[4,'gasto','ocio',24,'Cine con amigos','bizum'],
    [6,'gasto','super',27.8,'Fruta y verdura','efectivo'],[8,'gasto','salud',9.45,'Farmacia','tarjeta'],[10,'gasto','ropa',35.99,'Zapatillas','tarjeta'],
    [d - 1,'ingreso','nomina',1850,'Nómina','transf']
  ];
  const o = {};
  rows.forEach((r,i) => o['demo'+i] = {id:'demo'+i, k:r[1], fecha: day(r[0]), cat: r[2], importe: r[3], nota: r[4], pago: r[5], creado: i});
  [['super',310],['fuera',140],['casa',380],['ocio',95],['transporte',48]].forEach((r,i) => o['demop'+i] = {id:'demop'+i, k:'gasto', fecha: pm + '-1' + i, cat:r[0], importe:r[1], nota:'', pago:'tarjeta', creado:i});
  o.demopi = {id:'demopi', k:'ingreso', fecha: pm + '-28', cat:'nomina', importe:1850, nota:'Nómina', pago:'transf', creado:0};
  return o;
}

/* ---------- Datos ---------- */
function currentItems(){
  const S = store.S;
  const real = Object.keys(S.items).length > 0;
  isDemo = !real && (S.ready || !S.cached);
  return isDemo ? demoItems() : S.items;
}
const valid = v => v && !v.borrado && typeof v.fecha === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.fecha);
const isGasto = v => valid(v) && (!v.k || v.k === 'gasto');
const isIng = v => valid(v) && v.k === 'ingreso';
const isRet = v => valid(v) && v.k === 'retirada';
const isMov = v => isGasto(v) || isIng(v) || isRet(v);
const tipoDe = v => v.k === 'ingreso' ? 'ingreso' : v.k === 'retirada' ? 'retirada' : 'gasto';
const TIPO_TXT = {gasto: 'Gasto', ingreso: 'Ingreso', retirada: 'Retirada de efectivo'};
const amt = v => Number(v.importe) || 0;
const isFuture = (y, m) => y > TY || (y === TY && m > TM);
const isComplete = (y, m) => y < TY || (y === TY && m < TM);
const budgetVal = () => Number(store.S.settings.presupuesto) || 0;
const budgetYear = () => Number(store.S.settings.presupuestoAnual) || 0;

/* Categorías: las de serie más las tuyas; cada cambio se guarda como un registro {k:'cat'} */
let CAT = [];
function refreshCats(){
  const list = DEF_CATS.map(([id, nombre], i) => ({id, nombre, orden: i, def: true, presu: 0, periodo: 'mes', oculta: false}));
  if(!isDemo) Object.values(store.S.items).filter(v => v.k === 'cat' && !v.borrado && v.cat).forEach(r => {
    let c = list.find(x => x.id === r.cat);
    if(!c){ c = {id: r.cat, def: false, orden: 100, presu: 0, periodo: 'mes', oculta: false}; list.push(c); }
    Object.assign(c, {nombre: r.nombre || c.nombre || 'Sin nombre', oculta: !!r.oculta, presu: Number(r.presu) || 0, periodo: r.periodo === 'ano' ? 'ano' : 'mes', rid: r.id, orden: r.orden != null ? r.orden : c.orden});
  });
  else { // ejemplo con un par de presupuestos
    list.find(c => c.id === 'super').presu = 300; list.find(c => c.id === 'ocio').presu = 60;
    const r = list.find(c => c.id === 'ropa'); r.presu = 400; r.periodo = 'ano';
  }
  list.sort((a, b) => a.orden - b.orden || a.nombre.localeCompare(b.nombre));
  CAT = list;
}
const catsVisibles = () => CAT.filter(c => !c.oculta);
const catOf = id => CAT.find(c => c.id === id);
const catName = (id, k) => k === 'retirada' ? 'Retirada de efectivo' : k === 'ingreso' ? (ING_NAME[id] || 'Ingreso') : ((catOf(id) || {}).nombre || 'Otros');
function guardarCat(id, patch){
  const c = catOf(id) || {};
  const rid = c.rid || ('cat-' + id);
  const prev = store.S.items[rid] || {id: rid, k: 'cat', cat: id, nombre: c.nombre, orden: c.orden};
  store.put(rid, Object.assign({}, prev, patch, {k: 'cat', cat: id, fecha: undefined}));
}

function rowsOf(items, prefix, pred = isGasto){
  return Object.entries(items).filter(([,v]) => pred(v) && v.fecha.startsWith(prefix))
    .sort((a,b) => b[1].fecha.localeCompare(a[1].fecha) || (b[1].creado||0) - (a[1].creado||0));
}

function monthStats(items, y, m){
  const ym = ymOf(y, m);
  const rows = rowsOf(items, ym);
  const ingRows = rowsOf(items, ym, isIng);
  const total = rows.reduce((s,[,v]) => s + amt(v), 0);
  const ing = ingRows.reduce((s,[,v]) => s + amt(v), 0);
  const cats = {}, days = {}, ingCats = {};
  let biggest = null;
  rows.forEach(([,v]) => {
    cats[v.cat] = (cats[v.cat]||0) + amt(v);
    days[v.fecha] = (days[v.fecha]||0) + amt(v);
    if(!biggest || amt(v) > amt(biggest)) biggest = v;
  });
  ingRows.forEach(([,v]) => ingCats[v.cat] = (ingCats[v.cat]||0) + amt(v));
  const topDay = Object.entries(days).sort((a,b) => b[1]-a[1])[0] || null;
  const dim = new Date(y, m + 1, 0).getDate();
  const complete = isComplete(y, m);
  const elapsed = complete ? dim : Math.max(1, today.getDate());
  return {y, m, ym, rows, ingRows, total, ing, hasIng: ingRows.length > 0, n: rows.length, cats, ingCats, biggest, topDay, dim, elapsed, complete};
}
function yearCatTotals(items, y, hastaMes){
  const o = {};
  Object.values(items).forEach(v => { if(isGasto(v) && v.fecha.startsWith(y + '-') && Number(v.fecha.slice(5,7)) - 1 <= hastaMes) o[v.cat] = (o[v.cat]||0) + amt(v); });
  return o;
}

/* Uso del presupuesto de una categoría en el mes que se ve (o en su año si es anual) */
function catUso(c, st, anoTot){
  if(!c || !c.presu) return null;
  const usado = c.periodo === 'ano' ? (anoTot[c.id] || 0) : (st.cats[c.id] || 0);
  const p = usado / c.presu;
  return {usado, p, state: p > 1 ? 'over' : p > .85 ? 'near' : 'ok', texto: (c.periodo === 'ano' ? 'en el año: ' : '') + eur0.format(usado) + ' de ' + eur0.format(c.presu)};
}

function verdictState(st){
  const b = budgetVal();
  if(st.hasIng){
    const save = st.ing - st.total;
    if(save < 0) return 'bad';
    if(st.ing > 0 && save / st.ing < .1) return 'mid';
    if(b && st.total > b) return 'mid';
    return 'good';
  }
  if(b){ if(st.total > b) return 'bad'; if(st.total > b * .9) return 'mid'; return 'good'; }
  return '';
}
const STATE_TXT = {good:'Mes en verde', mid:'Mes ajustado', bad:'Mes en rojo'};

/* ---------- Fijos: se apuntan solos cada mes ---------- */
const fijos = () => Object.values(store.S.items).filter(v => v.k === 'fijo' && !v.borrado && v.desde && v.importe > 0);
const CADAS = [[1,'Cada mes'],[2,'Cada 2 meses'],[3,'Cada 3 meses (trimestral)'],[4,'Cada 4 meses'],[6,'Cada 6 meses (semestral)'],[12,'Una vez al año']];
const cadaDe = f => [1,2,3,4,6,12].includes(Number(f.cada)) ? Number(f.cada) : 1;
const cadaTxt = n => ({1:'cada mes', 2:'cada 2 meses', 3:'cada 3 meses', 4:'cada 4 meses', 6:'cada 6 meses', 12:'cada año'})[n];
// Fechas en las que toca un fijo entre dos días (incluidos), como 'AAAA-MM-DD'
function ocurrencias(f, desdeIso, hastaIso){
  const out = []; const cada = cadaDe(f);
  let [y, m] = ymParts(f.desde), guard = 0;
  while(guard++ < 1200){
    const ym = ymOf(y, m);
    if(f.hasta && ym > f.hasta) break;
    const d = Math.min(Number(f.dia) || 1, new Date(y, m + 1, 0).getDate());
    const fecha = ym + '-' + pad(d);
    if(fecha > hastaIso) break;
    if(fecha >= desdeIso) out.push(fecha);
    m += cada; while(m > 11){ m -= 12; y++; }
  }
  return out;
}
function generarFijos(){
  if(isDemo) return 0;
  const nuevos = [], hoy = iso(today);
  fijos().forEach(f => {
    ocurrencias(f, '0000-01-01', hoy).forEach(fecha => {
      const id = 'fijo-' + f.id + '-' + fecha.slice(0, 7);
      if(!store.has(id)) nuevos.push(Object.assign({id, k: f.tipo === 'ingreso' ? 'ingreso' : 'gasto', fecha, cat: f.cat, importe: Number(f.importe), nota: f.nota || '', pago: f.pago || '', fijo: f.id,
        creado: new Date(...fecha.split('-').map((x, i) => i === 1 ? x - 1 : +x)).getTime()}, f.variable ? {pendiente: true} : {}));
    });
  });
  return nuevos.length ? store.ensureMany(nuevos) : 0;
}
// Fijos que aún tienen que pasar en un mes (para la previsión) o en los próximos días
function fijosPendientes(desdeIso, hastaIso){
  const out = [];
  fijos().forEach(f => ocurrencias(f, desdeIso, hastaIso).forEach(fecha => {
    if(!store.has('fijo-' + f.id + '-' + fecha.slice(0, 7))) out.push({fecha, f, tipo: f.tipo === 'ingreso' ? 'ingreso' : 'gasto', importe: Number(f.importe)});
  }));
  return out.sort((a, b) => a.fecha.localeCompare(b.fecha));
}
// Previsión del mes en curso: los fijos se cuentan aparte y solo se proyecta el gasto variable
function prevision(st){
  if(!(st.y === TY && st.m === TM)) return null;
  const finMes = ymOf(TY, TM) + '-' + pad(st.dim);
  const pend = isDemo ? [] : fijosPendientes(iso(new Date(TY, TM, today.getDate() + 1)), finMes);
  const gasPend = pend.filter(p => p.tipo === 'gasto').reduce((a, p) => a + p.importe, 0);
  const ingPend = pend.filter(p => p.tipo === 'ingreso').reduce((a, p) => a + p.importe, 0);
  const fijosHechos = st.rows.filter(([, v]) => v.fijo).reduce((a, [, v]) => a + amt(v), 0);
  const variable = st.total - fijosHechos;
  const avgVar = variable / st.elapsed;
  const proj = avgVar * st.dim + fijosHechos + gasPend;
  const ingEsp = st.ing + ingPend;
  return {gasPend, ingPend, fijosHechos, variable, avgVar, proj, ingEsp, ahorroPrev: ingEsp - proj};
}
// Los ingresos que se apuntaban como una cifra por mes pasan a ser movimientos
function migrarIngresos(){
  const S = store.S.settings;
  if(isDemo || S.ingMigrado || !S.ingresos || !Object.keys(S.ingresos).length) return;
  const list = Object.entries(S.ingresos).filter(([ym, v]) => /^\d{4}-\d{2}$/.test(ym) && Number(v) > 0)
    .map(([ym, v]) => ({id: 'ing-mig-' + ym, k: 'ingreso', fecha: ym + '-01', cat: 'nomina', importe: Number(v), nota: 'Ingresos del mes', pago: '', creado: 0}));
  store.ensureMany(list);
  store.setSettings({ingMigrado: true});
}
function comprobarDia(){
  const n = new Date();
  if(iso(n) === iso(today)) return;
  const eraActual = view.y === TY && view.m === TM;
  const fechaVieja = iso(today);
  today = n; TY = n.getFullYear(); TM = n.getMonth();
  if(eraActual) view = {y: TY, m: TM};
  const d = $('date'); d.max = iso(today); if(!d.value || d.value === fechaVieja) d.value = iso(today);
  render();
}
setInterval(comprobarDia, 60000);
['focus', 'pageshow'].forEach(ev => addEventListener(ev, comprobarDia));
document.addEventListener('visibilitychange', () => { if(document.visibilityState === 'visible') comprobarDia(); });
let pasoPend = false;
function mantenimiento(){
  if(pasoPend) return; pasoPend = true;
  setTimeout(() => {
    pasoPend = false;
    migrarIngresos();
    const n = generarFijos();
    if(n) toast(n === 1 ? 'Se ha apuntado 1 movimiento fijo.' : 'Se han apuntado ' + n + ' movimientos fijos.');
  }, 0);
}

/* ---------- Pantalla principal ---------- */
function render(){
  const S = store.S;
  $('sync').dataset.mode = S.estado;
  $('syncTxt').textContent = ESTADOS[S.estado] || '';

  const items = currentItems();
  refreshCats();
  $('demo').hidden = !isDemo;

  $('monthName').textContent = cap(monthYear(view.y, view.m));
  $('next').disabled = (view.y > TY) || (view.y === TY && view.m >= TM);
  $('next').style.visibility = $('next').disabled ? 'hidden' : 'visible';

  const st = monthStats(items, view.y, view.m);
  const total = st.total;
  const anoTot = yearCatTotals(items, view.y, view.y < TY ? 11 : view.m);

  // Resumen
  $('total').textContent = eur.format(total);
  const budget = budgetVal();
  const bi = $('budget');
  if(document.activeElement !== bi) bi.value = amtStr(budget);
  const bar = $('bar');
  if(budget > 0){
    const p = total / budget;
    $('barFill').style.width = Math.min(100, p * 100) + '%';
    bar.dataset.state = p > 1 ? 'over' : p > .85 ? 'near' : 'ok';
    $('barNote').innerHTML = p > 1
      ? 'Te has pasado <b class="num">' + eur.format(total - budget) + '</b> del presupuesto.'
      : 'Te quedan <b class="num">' + eur.format(budget - total) + '</b> (' + Math.round(p*100) + ' % usado).';
  } else {
    $('barFill').style.width = '0'; bar.dataset.state = 'ok';
    $('barNote').textContent = 'Pon un presupuesto mensual para ver cuánto te queda.';
  }
  const pv = prevision(st);
  if(pv && pv.gasPend && budget > 0) $('barNote').innerHTML += ' Faltan por pasar <b class="num">' + eur.format(pv.gasPend) + '</b> de fijos este mes.';
  const sav = [];
  if(pv && (st.hasIng || pv.ingPend)){
    sav.push('<span>Ingresos <b>' + eur.format(st.ing) + '</b>' + (pv.ingPend ? ' + ' + eur.format(pv.ingPend) + ' previstos' : '') + '</span>');
    sav.push('<span>Ahorro previsto <b class="' + (pv.ahorroPrev < 0 ? 'neg' : '') + '">' + eur.format(pv.ahorroPrev) + '</b></span>');
    if(pv.ingEsp > 0) sav.push('<span>' + (pv.ahorroPrev < 0 ? 'A este ritmo gastarás más de lo que ingresas' : pct(pv.ahorroPrev / pv.ingEsp * 100) + ' de tus ingresos') + '</span>');
  } else if(st.hasIng){
    const save = st.ing - total;
    sav.push('<span>Ingresos <b>' + eur.format(st.ing) + '</b></span><span>' + (st.complete ? 'Ahorro' : 'Ahorro hasta hoy') + ' <b class="' + (save < 0 ? 'neg' : '') + '">' + eur.format(save) + '</b></span>');
    if(st.ing > 0) sav.push('<span>' + (save < 0 ? 'Gastaste más de lo que ingresaste' : pct(save / st.ing * 100) + ' de tus ingresos') + '</span>');
  } else sav.push('<span>Apunta tus ingresos con el botón + (tipo «Ingreso») o como fijo para ver tu ahorro.</span>');
  const ret = rowsOf(items, ymOf(view.y, view.m), isRet).reduce((a, [, v]) => a + amt(v), 0);
  if(ret){
    const enEfec = st.rows.filter(([, v]) => v.pago === 'efectivo').reduce((a, [, v]) => a + amt(v), 0);
    sav.push('<span class="cash">Sacaste <b>' + eur.format(ret) + '</b> del cajero · gastados en efectivo ' + eur.format(enEfec) + '</span>');
  }
  $('saving').innerHTML = sav.join('');
  const ba = budgetYear();
  if(ba){
    const gy = Object.values(anoTot).reduce((a, c) => a + c, 0);
    $('yearLine').hidden = false;
    $('yearLine').innerHTML = 'Presupuesto del año: <b class="num ' + (gy > ba ? 'neg' : '') + '">' + eur0.format(gy) + '</b> de ' + eur0.format(ba) + ' (' + pct(gy / ba * 100) + ')';
  } else $('yearLine').hidden = true;

  const isCurrent = view.y === TY && view.m === TM;
  const fijosMes = st.rows.filter(([, v]) => v.fijo).reduce((a, [, v]) => a + amt(v), 0);
  const avg = (total - fijosMes) / st.elapsed;
  $('avgLabel').textContent = fijosMes ? 'Media diaria sin fijos' : 'Media diaria';
  $('avg').textContent = st.n ? eur.format(avg) : '–';
  $('projLabel').textContent = isCurrent ? 'Previsión a fin de mes' : 'Total del mes';
  $('proj').textContent = st.n || (pv && pv.gasPend) ? eur.format(isCurrent ? pv.proj : total) : '–';
  $('count').textContent = st.n + st.ingRows.length + rowsOf(items, ymOf(view.y, view.m), isRet).length;

  const prev = new Date(view.y, view.m - 1, 1);
  const prevTotal = rowsOf(items, ymOf(prev.getFullYear(), prev.getMonth())).reduce((s,[,v]) => s + amt(v), 0);
  const prevName = monthLong(prev.getFullYear(), prev.getMonth());
  if(prevTotal > 0 && total > 0){
    const d = (total - prevTotal) / prevTotal * 100;
    $('delta').textContent = isCurrent
      ? 'Hasta hoy llevas ' + Math.abs(Math.round(d)) + ' % ' + (d >= 0 ? 'más' : 'menos') + ' que en todo ' + prevName + ' (' + eur.format(prevTotal) + ').'
      : 'Respecto a ' + prevName + ': ' + (d >= 0 ? '+' : '−') + Math.abs(Math.round(d)) + ' % (' + eur.format(prevTotal) + ').';
  } else $('delta').textContent = '';

  // Botones
  $('openMonthSub').textContent = monthYear(view.y, view.m) + (isComplete(view.y, view.m) ? '' : ' · provisional');
  $('openYearSub').textContent = view.y + (view.y < TY ? '' : ' · hasta hoy');
  $('rMesTxt').textContent = cap(monthYear(view.y, view.m));
  $('rAnoTxt').textContent = 'Año ' + view.y;
  pintarNotaExport();
  $('expBtn').disabled = isDemo;
  const nf = fijos().length;
  $('fijosSub').textContent = nf ? nf + (nf === 1 ? ' fijo activo' : ' fijos activos') : 'Alquiler, nómina, suscripciones…';
  const nb = CAT.filter(c => c.presu).length;
  $('catsSub').textContent = catsVisibles().length + ' categorías' + (nb ? ' · ' + nb + ' con presupuesto' : '');

  const c = store.S.cfg;
  $('conexSub').textContent = c ? c.owner + '/' + c.repo + ' · ' + (ESTADOS[store.S.estado] || '').toLowerCase() : 'Sin conectar: tus datos solo están en este dispositivo';
  pintarChips();
  renderBanners(items);
  pintarAvisoExport(items);
  pintarPendientes(items);
  pintarProximos();
  pintarCategorias(st, anoTot);
  pintarFiltrosSelects();
  pintarLista(items);

  if(openSheet && openSheet.vivo) openSheet.refresh();
  mantenimiento();
}

function pintarCategorias(st, anoTot){
  const total = st.total;
  const ids = new Set(Object.keys(st.cats));
  CAT.forEach(c => { if(c.presu && !c.oculta) ids.add(c.id); });
  const rows = [...ids].map(id => ({id, c: catOf(id), s: st.cats[id] || 0})).sort((a, b) => b.s - a.s || (b.c && b.c.presu ? 1 : 0) - (a.c && a.c.presu ? 1 : 0));
  const max = Math.max(1, ...rows.map(r => r.s));
  const box = $('cats'); box.innerHTML = '';
  if(!rows.length){ box.innerHTML = '<p class="empty">Aún no hay gastos este mes.</p>'; return; }
  rows.forEach(({id, c, s}) => {
    const u = catUso(c, st, anoTot);
    const el = document.createElement('div'); el.className = 'cat';
    el.innerHTML = '<span class="name"></span><span class="amt"></span><span class="track"><i></i></span>' + (u ? '<span class="presu"></span>' : '');
    el.querySelector('.name').textContent = catName(id);
    el.querySelector('.amt').innerHTML = eur.format(s) + (total ? '<small>' + Math.round(s / total * 100) + ' %</small>' : '');
    const i = el.querySelector('i');
    if(u){ i.style.width = Math.min(100, u.p * 100) + '%'; el.dataset.state = u.state; el.querySelector('.presu').textContent = u.texto + (u.p > 1 ? ' · te has pasado ' + eur0.format(u.usado - c.presu) : ' · ' + pct(u.p * 100)); }
    else i.style.width = (s / max * 100) + '%';
    box.appendChild(el);
  });
}

/* ---------- Alta rápida ---------- */
let tipoNuevo = 'gasto', selCat = 'super', selIng = 'nomina', selPago = '';
try{ selPago = localStorage.getItem('mg_pago') || ''; selCat = localStorage.getItem('mg_cat') || 'super'; selIng = localStorage.getItem('mg_cat_ing') || 'nomina'; }catch(e){}
const recordar = (k, v) => { try{ localStorage.setItem(k, v); }catch(e){} };
function elegirCat(k){
  if(tipoNuevo === 'ingreso'){ selIng = k; recordar('mg_cat_ing', k); } else { selCat = k; recordar('mg_cat', k); }
  pintarChips();
}
function pintarChips(){
  const box = $('chips');
  const ret = tipoNuevo === 'retirada';
  $('catBlock').hidden = ret; $('pagoBlock').hidden = ret; $('retNote').hidden = !ret;
  const lista = tipoNuevo === 'ingreso' ? ING_CATS : catsVisibles().map(c => [c.id, c.nombre]);
  let sel = tipoNuevo === 'ingreso' ? selIng : selCat;
  if(!ret && !lista.some(([k]) => k === sel)){ sel = lista[0] ? lista[0][0] : 'otros'; if(tipoNuevo === 'ingreso') selIng = sel; else selCat = sel; }
  const firma = tipoNuevo + '|' + lista.map(x => x.join(':')).join(',') + '|' + sel;
  if(box.dataset.firma !== firma){
    box.dataset.firma = firma; box.innerHTML = '';
    lista.forEach(([k, name]) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'chip'; b.textContent = name; b.dataset.cat = k;
      b.setAttribute('aria-pressed', k === sel ? 'true' : 'false');
      b.addEventListener('click', () => elegirCat(k));
      box.appendChild(b);
    });
  }
  const pb = $('pagoChips');
  if(!pb.childElementCount){
    PAGOS.forEach(([k, name]) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'chip'; b.textContent = name; b.dataset.pago = k;
      b.addEventListener('click', () => { selPago = selPago === k ? '' : k; recordar('mg_pago', selPago); pintarChips(); });
      pb.appendChild(b);
    });
  }
  pb.querySelectorAll('.chip').forEach(b => b.setAttribute('aria-pressed', b.dataset.pago === selPago ? 'true' : 'false'));
  $('addBtn').textContent = {gasto: 'Añadir gasto', ingreso: 'Añadir ingreso', retirada: 'Apuntar retirada'}[tipoNuevo];
  $('note').placeholder = {gasto: 'Concepto: Mercadona, gasolina…', ingreso: 'Concepto: nómina, venta…', retirada: 'Concepto (opcional): cajero, banco…'}[tipoNuevo];
}
function ponerTipo(t){ tipoNuevo = t; const r = document.querySelector('input[name="tipoNuevo"][value="' + t + '"]'); if(r) r.checked = true; pintarChips(); pintarSugerencias(); }
document.querySelectorAll('input[name="tipoNuevo"]').forEach(r => r.addEventListener('change', () => ponerTipo(r.value)));
$('date').value = iso(today);
$('date').max = iso(today);

/* Conceptos frecuentes: aprenden de lo que ya has apuntado */
function indiceConceptos(){
  const idx = {};
  Object.values(store.S.items).forEach(v => {
    if(!(isGasto(v) || isIng(v)) || !v.nota || v.pendiente) return;
    const key = tipoDe(v) + '|' + norm(v.nota);
    const e = idx[key] || (idx[key] = {nota: v.nota, tipo: tipoDe(v), n: 0, ult: '', cat: v.cat, pago: v.pago, importe: amt(v), importes: []});
    e.n++; e.importes.push(amt(v));
    if(v.fecha >= e.ult){ e.ult = v.fecha; e.nota = v.nota; e.cat = v.cat; e.pago = v.pago || ''; e.importe = amt(v); }
  });
  return Object.values(idx);
}
function pintarSugerencias(){
  const box = $('sugs'); box.innerHTML = '';
  if(isDemo || tipoNuevo === 'retirada') return;
  const q = norm($('note').value);
  let lista = indiceConceptos().filter(e => e.tipo === tipoNuevo);
  if(q){
    lista = lista.filter(e => norm(e.nota) !== q && norm(e.nota).split(/\s+/).some(w => w.startsWith(q)) || norm(e.nota).startsWith(q) && norm(e.nota) !== q);
    lista.sort((a, b) => (norm(b.nota).startsWith(q) - norm(a.nota).startsWith(q)) || b.n - a.n || b.ult.localeCompare(a.ult));
  } else lista.sort((a, b) => b.n - a.n || b.ult.localeCompare(a.ult));
  lista.slice(0, q ? 4 : 5).forEach(e => {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'sug';
    b.innerHTML = '<b></b><span></span>';
    b.querySelector('b').textContent = e.nota;
    b.querySelector('span').textContent = catName(e.cat, e.tipo) + (PAGO_NAME[e.pago] ? ' · ' + PAGO_NAME[e.pago] : '');
    b.addEventListener('click', () => usarConcepto(e));
    box.appendChild(b);
  });
  box.dataset.titulo = !q && box.childElementCount ? 'Frecuentes' : '';
}
function usarConcepto(e){
  $('note').value = e.nota;
  if(e.tipo === 'ingreso') selIng = e.cat; else if(catOf(e.cat) && !catOf(e.cat).oculta) selCat = e.cat;
  if(e.pago !== undefined){ selPago = e.pago || ''; }
  // Si siempre cuesta lo mismo (el café, el bus) y no has escrito importe, lo propone
  const iguales = e.importes.length >= 2 && e.importes.slice(-3).every(x => x === e.importe);
  if(!$('amount').value.trim() && iguales){ $('amount').value = amtStr(e.importe); }
  pintarChips(); pintarSugerencias();
  if(!$('amount').value.trim()) $('amount').focus();
}
$('note').addEventListener('input', pintarSugerencias);

/* Abrir y cerrar la hoja de alta */
const dlgAlta = $('alta');
function abrirAlta(tipo){
  $('err').textContent = '';
  $('amount').value = ''; $('note').value = '';
  $('date').max = iso(today); $('date').value = iso(today);
  ponerTipo(tipo || 'gasto');
  dlgAlta.showModal();
  $('amount').focus();
}
$('fab').addEventListener('click', () => abrirAlta('gasto'));
$('altaCerrar').addEventListener('click', () => dlgAlta.close());
dlgAlta.addEventListener('click', e => { if(e.target === dlgAlta) dlgAlta.close(); });
$('amount').addEventListener('keydown', e => { if(e.key === 'Enter'){ e.preventDefault(); $('note').focus(); } });

function avisoPresupuesto(cat, fecha){
  const c = catOf(cat); if(!c || !c.presu) return '';
  const [y, m] = ymParts(fecha.slice(0, 7));
  const items = currentItems();
  const st = monthStats(items, y, m);
  const u = catUso(c, st, yearCatTotals(items, y, y < TY ? 11 : m));
  if(!u || u.p <= .85) return '';
  return u.p > 1 ? ' · ' + c.nombre + ': te has pasado del presupuesto' + (c.periodo === 'ano' ? ' del año' : '') : ' · ' + c.nombre + ': llevas el ' + pct(u.p * 100) + ' del presupuesto' + (c.periodo === 'ano' ? ' del año' : '');
}

$('addForm').addEventListener('submit', e => {
  e.preventDefault();
  const a = parseAmount($('amount').value);
  if(!(a > 0)){ $('err').textContent = 'Escribe un importe mayor que cero, por ejemplo 12,50 o 1.200.'; $('amount').focus(); return; }
  const fecha = $('date').value || iso(today);
  if(fecha > iso(today)){ $('err').textContent = 'La fecha no puede ser posterior a hoy. Para pagos futuros usa un fijo.'; return; }
  $('err').textContent = '';
  const k = tipoNuevo;
  const cat = k === 'ingreso' ? selIng : k === 'retirada' ? '' : selCat;
  if(k === 'gasto') recordar('mg_cat', cat); else if(k === 'ingreso') recordar('mg_cat_ing', cat);
  const id = store.newId();
  store.put(id, {k, fecha, cat, importe: a, nota: $('note').value.trim(), pago: k === 'retirada' ? '' : selPago, creado: Date.now()});
  dlgAlta.close();
  const [yy, mm] = fecha.split('-').map(Number);
  if(yy !== view.y || mm - 1 !== view.m){ view = {y: yy, m: mm - 1}; render(); }
  const msg = k === 'retirada' ? 'Retirada apuntada: ' + eur.format(a)
    : (k === 'ingreso' ? 'Ingreso añadido: ' : 'Añadido: ') + eur.format(a) + ' en ' + catName(cat, k) + (k === 'gasto' ? avisoPresupuesto(cat, fecha) : '');
  toast(msg, {label: 'Deshacer', fn: () => { store.remove(id); toast('Quitado'); }});
});
$('amount').addEventListener('input', () => $('err').textContent = '');
$('budget').addEventListener('change', () => {
  const v = $('budget').value.trim();
  const n = v === '' ? 0 : parseAmount(v);
  if(isNaN(n) || n < 0){ toast('Escribe el presupuesto en euros, por ejemplo 1200.'); render(); return; }
  store.setSettings({presupuesto: n});
});
$('prev').addEventListener('click', () => { view.m--; if(view.m < 0){ view.m = 11; view.y--; } render(); });
$('next').addEventListener('click', () => { view.m++; if(view.m > 11){ view.m = 0; view.y++; } render(); });

/* ---------- Movimientos: buscar y filtrar ---------- */
const filt = {q: '', ambito: 'mes', tipo: '', cat: '', pago: ''};
let limite = 60;
function pintarFiltrosSelects(){
  const fc = $('fCat'), cur = filt.cat;
  const opts = '<option value="">Todas las categorías</option><optgroup label="Gastos">' + CAT.map(c => '<option value="' + esc(c.id) + '">' + esc(c.nombre) + (c.oculta ? ' (oculta)' : '') + '</option>').join('') + '</optgroup><optgroup label="Ingresos">' + ING_CATS.map(([k, n]) => '<option value="' + k + '">' + esc(n) + '</option>').join('') + '</optgroup>';
  if(fc.dataset.firma !== opts){ fc.dataset.firma = opts; fc.innerHTML = opts; }
  fc.value = cur;
  const fp = $('fPago');
  if(!fp.childElementCount) fp.innerHTML = '<option value="">Cualquier forma de pago</option>' + PAGOS.map(([k, n]) => '<option value="' + k + '">' + n + '</option>').join('') + '<option value="-">Sin indicar</option>';
  fp.value = filt.pago;
}
function filtrados(items){
  const pref = filt.ambito === 'mes' ? ymOf(view.y, view.m) : filt.ambito === 'ano' ? String(view.y) : '';
  const q = norm(filt.q);
  const qn = parseAmount(filt.q);
  return Object.entries(items).filter(([, v]) => {
    if(!isMov(v) || !v.fecha.startsWith(pref)) return false;
    const k = tipoDe(v);
    if(filt.tipo === 'fijo' ? !v.fijo : filt.tipo === 'pend' ? !v.pendiente : filt.tipo && filt.tipo !== k) return false;
    if(filt.cat && v.cat !== filt.cat) return false;
    if(filt.pago === '-' ? !!v.pago : filt.pago && v.pago !== filt.pago) return false;
    if(q){
      const txt = norm([v.nota, catName(v.cat, v.k), PAGO_NAME[v.pago] || ''].join(' '));
      const okNum = !isNaN(qn) && Math.abs(amt(v) - qn) < .005;
      if(!txt.includes(q) && !okNum) return false;
    }
    return true;
  }).sort((a,b) => b[1].fecha.localeCompare(a[1].fecha) || (b[1].creado||0) - (a[1].creado||0));
}
function hayFiltros(){ return !!(filt.q || filt.tipo || filt.cat || filt.pago || filt.ambito !== 'mes'); }
function pintarLista(items){
  const rows = filtrados(items);
  const suma = t => rows.filter(([, v]) => tipoDe(v) === t).reduce((s, [, v]) => s + amt(v), 0);
  const g = suma('gasto'), ing = suma('ingreso'), ret = suma('retirada');
  $('fLimpiar').hidden = !hayFiltros();
  $('filtSum').textContent = rows.length ? rows.length + (rows.length === 1 ? ' movimiento' : ' movimientos') + ' · gastos ' + eur.format(g) + (ing ? ' · ingresos ' + eur.format(ing) : '') + (ret ? ' · retiradas ' + eur.format(ret) : '') : '';
  const list = $('list'); list.innerHTML = '';
  if(!rows.length){
    list.innerHTML = '<p class="empty">' + (hayFiltros() ? 'Nada coincide con la búsqueda o los filtros.' : 'Cuando apuntes un gasto o un ingreso aparecerá aquí, agrupado por día.') + '</p>';
    $('more').hidden = true; return;
  }
  const yest = new Date(today); yest.setDate(today.getDate() - 1);
  let curDay = null, box = null, dayTotal = 0, headAmt = null;
  rows.slice(0, limite).forEach(([id, v]) => {
    if(v.fecha !== curDay){
      curDay = v.fecha; dayTotal = 0;
      box = document.createElement('div'); box.className = 'day';
      const h = document.createElement('div'); h.className = 'dayhead';
      const [yy,mm,dd] = v.fecha.split('-').map(Number);
      const dt = new Date(yy, mm-1, dd);
      const lbl = v.fecha === iso(today) ? 'Hoy' : v.fecha === iso(yest) ? 'Ayer' : dt.toLocaleDateString('es-ES', {weekday:'long', day:'numeric', month:'short', year: yy === TY ? undefined : 'numeric'});
      h.innerHTML = '<span></span><span class="num"></span>';
      h.firstChild.textContent = lbl; headAmt = h.lastChild;
      box.appendChild(h); list.appendChild(box);
    }
    const t = tipoDe(v);
    if(t === 'gasto') dayTotal += amt(v);
    headAmt.textContent = dayTotal ? eur.format(dayTotal) : '';
    const r = document.createElement('button'); r.type = 'button'; r.className = 'item' + (t === 'ingreso' ? ' ing' : t === 'retirada' ? ' ret' : '') + (v.pendiente ? ' pend' : '');
    r.innerHTML = '<span class="what"><strong></strong><span></span></span><span class="num"></span><span class="chev" aria-hidden="true">›</span>';
    r.querySelector('strong').textContent = v.nota || catName(v.cat, v.k);
    r.querySelector('.what span').textContent = [v.nota ? catName(v.cat, v.k) : (t === 'ingreso' ? 'Ingreso' : ''), PAGO_NAME[v.pago], v.fijo ? 'Fijo' : '', v.pendiente ? 'Por confirmar' : ''].filter(Boolean).join(' · ');
    r.querySelector('.num').textContent = (t === 'ingreso' ? '+' : '') + (v.pendiente ? '≈ ' : '') + eur.format(amt(v));
    r.setAttribute('aria-label', TIPO_TXT[t] + ' ' + (v.nota || catName(v.cat, v.k)) + ', ' + eur.format(amt(v)) + (v.pendiente ? ', importe por confirmar' : '') + '. Toca para editar');
    r.addEventListener('click', () => editar(id));
    box.appendChild(r);
  });
  $('more').hidden = rows.length <= limite;
  $('more').textContent = 'Mostrar más (' + (rows.length - limite) + ' restantes)';
}
$('q').addEventListener('input', () => { filt.q = $('q').value; limite = 60; render(); });
$('fAmbito').addEventListener('change', () => { filt.ambito = $('fAmbito').value; limite = 60; render(); });
$('fTipo').addEventListener('change', () => { filt.tipo = $('fTipo').value; limite = 60; render(); });
$('fCat').addEventListener('change', () => { filt.cat = $('fCat').value; limite = 60; render(); });
$('fPago').addEventListener('change', () => { filt.pago = $('fPago').value; limite = 60; render(); });
$('fLimpiar').addEventListener('click', () => {
  Object.assign(filt, {q: '', ambito: 'mes', tipo: '', cat: '', pago: ''});
  $('q').value = ''; $('fAmbito').value = 'mes'; $('fTipo').value = ''; render();
});
$('more').addEventListener('click', () => { limite += 200; render(); });
$('expFilt').addEventListener('click', () => {
  if(isDemo){ toast('Apunta tu primer movimiento para poder exportar.'); return; }
  const rows = filtrados(currentItems()).map(([, v]) => v);
  if(!rows.length){ toast('No hay movimientos con esos filtros.'); return; }
  descargar('movimientos-filtrados.csv', '﻿' + csvMovimientos(rows).join('\r\n') + '\r\n', 'text/csv;charset=utf-8');
  toast('Descargado: movimientos-filtrados.csv');
});

/* ---------- Hojas (resúmenes y formularios) ---------- */
let openSheet = null, lastFocus = null;
function openOverlay(build, opts = {}){
  lastFocus = document.activeElement;
  openSheet = {vivo: !opts.estatica, refresh(){ $('sheet').innerHTML = build(); wire(); }};
  function wire(){
    $('sheet').querySelectorAll('.close,[data-cerrar]').forEach(b => b.addEventListener('click', closeOverlay));
    $('sheet').querySelectorAll('[data-csv]').forEach(b => b.addEventListener('click', () => doExport(...b.dataset.csv.split('|'))));
    if(opts.wire) opts.wire($('sheet'));
  }
  openSheet.refresh();
  $('ov').hidden = false; document.body.style.overflow = 'hidden';
  $('sheet').scrollTop = 0; $('sheet').focus();
}
function closeOverlay(){ $('ov').hidden = true; openSheet = null; document.body.style.overflow = ''; if(lastFocus && lastFocus.focus) lastFocus.focus(); }
$('ov').addEventListener('click', e => { if(e.target === $('ov')) closeOverlay(); });
$('ov').addEventListener('keydown', e => { if(e.key === 'Escape') closeOverlay(); });
const shead = (eyebrow, title) => '<div class="shead"><div><div class="label">' + eyebrow + '</div><h2 id="sheetTitle">' + esc(title) + '</h2></div><button class="close" type="button" aria-label="Cerrar">✕</button></div>';
const opcionesCat = (k, sel) => (k === 'ingreso' ? ING_CATS : CAT.filter(c => !c.oculta || c.id === sel).map(c => [c.id, c.nombre])).map(([id, n]) => '<option value="' + esc(id) + '"' + (id === sel ? ' selected' : '') + '>' + esc(n) + '</option>').join('');
const opcionesPago = sel => '<option value="">Sin indicar</option>' + PAGOS.map(([k, n]) => '<option value="' + k + '"' + (k === sel ? ' selected' : '') + '>' + n + '</option>').join('');

/* Editar un movimiento (y confirmar recibos de importe variable) */
function editar(id){
  const items = currentItems();
  const v = items[id]; if(!v) return;
  if(isDemo){ toast('Estos son movimientos de ejemplo. Apunta uno tuyo para poder editarlo.'); return; }
  let k = tipoDe(v);
  const f = v.fijo ? fijos().find(x => x.id === v.fijo) : null;
  const confirmar = !!v.pendiente;
  const tit = confirmar ? 'Confirmar importe' : {gasto: 'Editar gasto', ingreso: 'Editar ingreso', retirada: 'Editar retirada'}[k];
  openOverlay(() =>
    shead(tit, v.nota || catName(v.cat, v.k)) +
    (confirmar ? '<p class="note">Este recibo se apuntó con el importe aproximado del fijo (' + eur.format(amt(v)) + '). Escribe lo que te han cobrado de verdad.</p>' : '') +
    '<div class="seg sm" role="radiogroup" aria-label="Tipo">' + ['gasto', 'ingreso', 'retirada'].map(t => '<label><input type="radio" name="eTipo" value="' + t + '"' + (k === t ? ' checked' : '') + '><span>' + {gasto: 'Gasto', ingreso: 'Ingreso', retirada: 'Sacar efectivo'}[t] + '</span></label>').join('') + '</div>' +
    '<label class="campo">Importe<input id="eImp" inputmode="decimal" value="' + esc(amtStr(amt(v))) + '"></label>' +
    '<label class="campo" id="eCatL">Categoría<select id="eCat">' + opcionesCat(k, v.cat) + '</select></label>' +
    '<label class="campo">Concepto<input id="eNota" maxlength="80" value="' + esc(v.nota || '') + '"></label>' +
    '<div class="campos2"><label class="campo">Fecha<input id="eFecha" type="date" value="' + esc(v.fecha) + '" max="' + iso(today) + '"></label>' +
    '<label class="campo" id="ePagoL">Forma de pago<select id="ePago">' + opcionesPago(v.pago || '') + '</select></label></div>' +
    (v.fijo && !confirmar ? '<p class="note">Viene del fijo «' + esc(f ? f.nota : 'eliminado') + '». Los cambios solo afectan a esta vez; para cambiar las siguientes, edita el fijo.</p>' : '') +
    '<p class="err" id="eErr" role="status"></p>' +
    '<div class="sbtns"><button class="primary" type="button" id="eGuardar">' + (confirmar ? 'Confirmar importe' : 'Guardar cambios') + '</button><button class="ghost danger" type="button" id="eBorrar">Borrar</button></div>',
  {estatica: true, wire(sh){
    const ver = () => { sh.querySelector('#eCatL').hidden = k === 'retirada'; sh.querySelector('#ePagoL').hidden = k === 'retirada'; };
    ver();
    sh.querySelectorAll('input[name="eTipo"]').forEach(r => r.addEventListener('change', () => {
      k = r.value; sh.querySelector('#eCat').innerHTML = opcionesCat(k, k === 'ingreso' ? 'nomina' : 'otros'); ver();
    }));
    if(confirmar) setTimeout(() => { const i = sh.querySelector('#eImp'); i.focus(); i.select(); }, 50);
    sh.querySelector('#eGuardar').addEventListener('click', () => {
      const a = parseAmount(sh.querySelector('#eImp').value);
      if(!(a > 0)){ sh.querySelector('#eErr').textContent = 'Escribe un importe mayor que cero.'; return; }
      const fecha = sh.querySelector('#eFecha').value || v.fecha;
      const cat = k === 'retirada' ? '' : sh.querySelector('#eCat').value;
      const nuevo = Object.assign({}, v, {k, importe: a, cat, nota: sh.querySelector('#eNota').value.trim(), fecha, pago: k === 'retirada' ? '' : sh.querySelector('#ePago').value});
      delete nuevo.pendiente;
      store.put(id, nuevo);
      closeOverlay(); toast((confirmar ? 'Importe confirmado' : 'Cambios guardados') + (k === 'gasto' ? avisoPresupuesto(cat, fecha) : ''));
    });
    sh.querySelector('#eBorrar').addEventListener('click', () => { closeOverlay(); borrar(id); });
  }});
}
function borrar(id){
  const v = store.S.items[id]; if(!v) return;
  store.remove(id);
  toast(({gasto: 'Gasto borrado: ', ingreso: 'Ingreso borrado: ', retirada: 'Retirada borrada: '})[tipoDe(v)] + (v.nota || catName(v.cat, v.k)) + ' ' + eur.format(amt(v)), {label: 'Deshacer', fn: () => { store.restore(id); toast('Recuperado'); }});
}

/* Fijos */
function abrirFijos(editId){
  if(isDemo){ toast('Apunta tu primer movimiento para crear fijos.'); return; }
  let edit = editId ? fijos().find(f => f.id === editId) : null;
  let k = edit && edit.tipo === 'ingreso' ? 'ingreso' : 'gasto';
  const lista = () => fijos().sort((a, b) => (a.tipo === 'ingreso' ? 0 : 1) - (b.tipo === 'ingreso' ? 0 : 1) || (a.dia - b.dia));
  const proxima = f => { const o = ocurrencias(f, iso(new Date(TY, TM, today.getDate() + 1)), iso(new Date(TY + 2, TM, 1))); return o[0] ? fechaCorta(o[0]) : ''; };
  const descr = f => [f.tipo === 'ingreso' ? 'Ingreso' : catName(f.cat), cadaTxt(cadaDe(f)) + ', día ' + f.dia, f.variable ? 'importe variable' : '', f.hasta ? 'hasta ' + ymLabel(f.hasta) : '', PAGO_NAME[f.pago], proxima(f) ? 'próximo: ' + proxima(f) : 'terminado'].filter(Boolean).join(' · ');
  const activo = f => !f.hasta || f.hasta >= ymOf(TY, TM);
  const alMes = f => Number(f.importe) / cadaDe(f);
  const totalG = () => lista().filter(f => f.tipo !== 'ingreso' && activo(f)).reduce((s, f) => s + alMes(f), 0);
  const totalI = () => lista().filter(f => f.tipo === 'ingreso' && activo(f)).reduce((s, f) => s + alMes(f), 0);
  const build = () => shead('Ajustes', 'Gastos e ingresos fijos') +
    '<p class="note">Se apuntan solos en su día, también si no abres la app. Los de importe variable (luz, agua) se apuntan con el importe aproximado y te pido confirmarlo. Si borras uno de esos movimientos, no vuelve a aparecer.</p>' +
    (lista().length ? '<div class="sec"><h3>Equivale a ' + eur.format(totalG()) + ' al mes en gastos fijos' + (totalI() ? ' · ' + eur.format(totalI()) + ' en ingresos' : '') + '</h3><ul class="fijos">' + lista().map(f =>
      '<li><div class="fi"><strong>' + esc(f.nota) + '</strong><span>' + esc(descr(f)) + '</span></div><span class="num' + (f.tipo === 'ingreso' ? ' pos' : '') + '">' + (f.tipo === 'ingreso' ? '+' : '') + (f.variable ? '≈ ' : '') + eur.format(f.importe) + '</span>' +
      '<div class="fa"><button class="link" type="button" data-editf="' + esc(f.id) + '">Editar</button><button class="link danger" type="button" data-quitarf="' + esc(f.id) + '">Quitar</button></div></li>').join('') + '</ul></div>' : '') +
    '<div class="sec"><h3>' + (edit ? 'Editar «' + esc(edit.nota) + '»' : 'Nuevo fijo') + '</h3><div class="fform">' +
    '<div class="seg sm" role="radiogroup" aria-label="Tipo"><label><input type="radio" name="fTipoN" value="gasto"' + (k === 'gasto' ? ' checked' : '') + '><span>Gasto</span></label><label><input type="radio" name="fTipoN" value="ingreso"' + (k === 'ingreso' ? ' checked' : '') + '><span>Ingreso</span></label></div>' +
    '<label class="campo">Concepto<input id="fNota" maxlength="80" placeholder="Alquiler, nómina, Netflix…" value="' + esc(edit ? edit.nota : '') + '"></label>' +
    '<div class="campos2"><label class="campo">Importe<input id="fImp" inputmode="decimal" value="' + esc(edit ? amtStr(edit.importe) : '') + '"></label>' +
    '<label class="campo">Día del mes<input id="fDia" type="number" min="1" max="31" inputmode="numeric" value="' + esc(edit ? edit.dia : 1) + '"></label></div>' +
    '<label class="check"><input type="checkbox" id="fVar"' + (edit && edit.variable ? ' checked' : '') + '><span>El importe cambia cada vez (luz, agua, gas). Se apunta el aproximado y te pido confirmarlo.</span></label>' +
    '<label class="campo">Se repite<select id="fCada">' + CADAS.map(([n, t]) => '<option value="' + n + '"' + ((edit ? cadaDe(edit) : 1) === n ? ' selected' : '') + '>' + t + '</option>').join('') + '</select></label>' +
    '<div class="campos2"><label class="campo">Categoría<select id="fCatN">' + opcionesCat(k, edit ? edit.cat : (k === 'ingreso' ? 'nomina' : 'casa')) + '</select></label>' +
    '<label class="campo">Forma de pago<select id="fPagoN">' + opcionesPago(edit ? edit.pago : (k === 'ingreso' ? 'transf' : 'domic')) + '</select></label></div>' +
    '<div class="campos2"><label class="campo">Primer cargo (mes)<input id="fDesde" type="month" value="' + esc(edit ? edit.desde : ymOf(TY, TM)) + '"></label>' +
    '<label class="campo">Hasta (opcional)<input id="fHasta" type="month" value="' + esc(edit ? (edit.hasta || '') : '') + '"></label></div>' +
    '<p class="err" id="fErr" role="status"></p>' +
    '<div class="sbtns"><button class="primary" type="button" id="fGuardar">' + (edit ? 'Guardar cambios' : 'Añadir fijo') + '</button>' + (edit ? '<button class="ghost" type="button" id="fCancelar">Cancelar</button>' : '') + '</div></div></div>';
  const wire = sh => {
    sh.querySelectorAll('input[name="fTipoN"]').forEach(r => r.addEventListener('change', () => {
      k = r.value; sh.querySelector('#fCatN').innerHTML = opcionesCat(k, k === 'ingreso' ? 'nomina' : 'casa');
      sh.querySelector('#fPagoN').innerHTML = opcionesPago(k === 'ingreso' ? 'transf' : 'domic');
    }));
    sh.querySelectorAll('[data-editf]').forEach(b => b.addEventListener('click', () => { edit = fijos().find(f => f.id === b.dataset.editf); k = edit && edit.tipo === 'ingreso' ? 'ingreso' : 'gasto'; openSheet.refresh(); sh.querySelector('#fNota').focus(); }));
    sh.querySelectorAll('[data-quitarf]').forEach(b => b.addEventListener('click', () => {
      if(!b.dataset.confirm){ b.dataset.confirm = '1'; b.textContent = '¿Seguro?'; setTimeout(() => { if(b.isConnected){ delete b.dataset.confirm; b.textContent = 'Quitar'; } }, 3000); return; }
      const f = fijos().find(x => x.id === b.dataset.quitarf);
      store.remove(b.dataset.quitarf); if(edit && edit.id === b.dataset.quitarf) edit = null;
      openSheet.refresh();
      toast('Fijo quitado: ' + (f ? f.nota : '') + '. Lo ya apuntado se queda.', {label: 'Deshacer', fn: () => { store.restore(f.id); if(openSheet) openSheet.refresh(); }});
    }));
    const c = sh.querySelector('#fCancelar'); if(c) c.addEventListener('click', () => { edit = null; k = 'gasto'; openSheet.refresh(); });
    sh.querySelector('#fGuardar').addEventListener('click', () => {
      const nota = sh.querySelector('#fNota').value.trim(), imp = parseAmount(sh.querySelector('#fImp').value);
      const dia = Math.round(Number(sh.querySelector('#fDia').value)), desde = sh.querySelector('#fDesde').value, hasta = sh.querySelector('#fHasta').value;
      const err = sh.querySelector('#fErr');
      if(!nota){ err.textContent = 'Ponle un concepto, por ejemplo «Alquiler».'; return; }
      if(!(imp > 0)){ err.textContent = 'Escribe un importe mayor que cero.'; return; }
      if(!(dia >= 1 && dia <= 31)){ err.textContent = 'El día tiene que estar entre 1 y 31.'; return; }
      if(!/^\d{4}-\d{2}$/.test(desde)){ err.textContent = 'Elige desde qué mes se apunta.'; return; }
      if(hasta && hasta < desde){ err.textContent = '«Hasta» no puede ser anterior al primer cargo.'; return; }
      const id = edit ? edit.id : store.newId();
      store.put(id, Object.assign({}, edit || {}, {k: 'fijo', tipo: k, nota, importe: imp, dia, desde, hasta: hasta || '', cada: Number(sh.querySelector('#fCada').value) || 1, variable: sh.querySelector('#fVar').checked,
        cat: sh.querySelector('#fCatN').value, pago: sh.querySelector('#fPagoN').value, creado: edit ? edit.creado : Date.now(), fecha: undefined}));
      toast(edit ? 'Fijo actualizado. Los meses ya apuntados no cambian.' : 'Fijo añadido: ' + nota);
      edit = null; k = 'gasto'; openSheet.refresh();
    });
  };
  openOverlay(build, {estatica: true, wire});
}
$('openFijos').addEventListener('click', () => abrirFijos());

/* Categorías y presupuestos */
function abrirCats(){
  if(isDemo){ toast('Apunta tu primer movimiento para cambiar categorías y presupuestos.'); return; }
  const uso = {};
  Object.values(store.S.items).forEach(v => { if(isGasto(v)) uso[v.cat] = (uso[v.cat] || 0) + 1; });
  const build = () => { refreshCats(); return shead('Ajustes', 'Categorías y presupuestos') +
    '<div class="sec"><h3>Presupuesto total</h3><div class="campos2">' +
    '<label class="campo">Al mes<input id="pMes" inputmode="decimal" value="' + esc(amtStr(budgetVal())) + '" placeholder="Sin presupuesto"></label>' +
    '<label class="campo">Al año<input id="pAno" inputmode="decimal" value="' + esc(amtStr(budgetYear())) + '" placeholder="Sin presupuesto"></label></div>' +
    '<p class="note">Puedes poner uno, otro o los dos. El anual sirve para gastos que no caen todos los meses, como vacaciones o regalos.</p></div>' +
    '<div class="sec"><h3>Categorías de gasto</h3><p class="note">Pon un presupuesto por mes o por año a las categorías que quieras vigilar. Las ocultas no salen al apuntar, pero sus gastos se conservan.</p><ul class="catlist">' +
    CAT.map(c => '<li data-cat="' + esc(c.id) + '"' + (c.oculta ? ' class="oculta"' : '') + '>' +
      '<input class="cn" value="' + esc(c.nombre) + '" maxlength="30" aria-label="Nombre de la categoría">' +
      '<div class="cp"><input class="cpi" inputmode="decimal" value="' + esc(amtStr(c.presu)) + '" placeholder="€" aria-label="Presupuesto de ' + esc(c.nombre) + '"><select class="cps" aria-label="Periodo del presupuesto"><option value="mes"' + (c.periodo === 'mes' ? ' selected' : '') + '>al mes</option><option value="ano"' + (c.periodo === 'ano' ? ' selected' : '') + '>al año</option></select></div>' +
      '<div class="ca"><span class="uso">' + (uso[c.id] ? uso[c.id] + (uso[c.id] === 1 ? ' gasto' : ' gastos') : 'Sin gastos') + '</span><button class="link" type="button" data-ocultar>' + (c.oculta ? 'Mostrar' : 'Ocultar') + '</button></div></li>').join('') +
    '</ul><div class="addcat"><input id="nuevaCat" maxlength="30" placeholder="Nueva categoría: Mascotas, Coche…" aria-label="Nombre de la nueva categoría"><button class="ghost" type="button" id="addCat">Añadir</button></div></div>'; };
  const wire = sh => {
    const setG = (el, key) => el.addEventListener('change', () => {
      const n = el.value.trim() === '' ? 0 : parseAmount(el.value);
      if(isNaN(n) || n < 0){ toast('Escribe el presupuesto en euros.'); return; }
      store.setSettings({[key]: n}); toast('Presupuesto guardado');
    });
    setG(sh.querySelector('#pMes'), 'presupuesto'); setG(sh.querySelector('#pAno'), 'presupuestoAnual');
    sh.querySelectorAll('.catlist li').forEach(li => {
      const id = li.dataset.cat;
      li.querySelector('.cn').addEventListener('change', e => { const n = e.target.value.trim(); if(!n){ e.target.value = catName(id); return; } guardarCat(id, {nombre: n}); toast('Categoría renombrada'); });
      const pi = li.querySelector('.cpi'), ps = li.querySelector('.cps');
      const savePresu = () => { const n = pi.value.trim() === '' ? 0 : parseAmount(pi.value); if(isNaN(n) || n < 0){ toast('Escribe el presupuesto en euros.'); return; } const antes = (catOf(id) || {}).presu || 0; guardarCat(id, {presu: n, periodo: ps.value}); if(!n && !antes) return; toast(n ? 'Presupuesto de ' + catName(id) + ': ' + eur0.format(n) + (ps.value === 'ano' ? ' al año' : ' al mes') : 'Presupuesto quitado'); };
      pi.addEventListener('change', savePresu); ps.addEventListener('change', savePresu);
      li.querySelector('[data-ocultar]').addEventListener('click', () => {
        const c = catOf(id); const vis = catsVisibles();
        if(!c.oculta && vis.length <= 1){ toast('Tiene que quedar al menos una categoría visible.'); return; }
        guardarCat(id, {oculta: !c.oculta}); openSheet.refresh();
      });
    });
    sh.querySelector('#addCat').addEventListener('click', () => {
      const n = sh.querySelector('#nuevaCat').value.trim();
      if(!n){ sh.querySelector('#nuevaCat').focus(); return; }
      const existe = CAT.find(c => norm(c.nombre) === norm(n));
      if(existe){ if(existe.oculta) guardarCat(existe.id, {oculta: false}); toast('Ya tienes la categoría ' + existe.nombre); openSheet.refresh(); return; }
      const id = 'c' + store.newId().replace(/-/g, '').slice(0, 8);
      const maxOrden = Math.max(...CAT.map(c => c.orden));
      store.put('cat-' + id, {k: 'cat', cat: id, nombre: n, orden: maxOrden + 1, presu: 0, periodo: 'mes'});
      toast('Categoría añadida: ' + n); openSheet.refresh();
    });
  };
  openOverlay(build, {estatica: true, wire});
}
$('openCats').addEventListener('click', abrirCats);

/* ---------- Inicio: recibos por confirmar y próximos cargos ---------- */
const fechaCorta = f => { const [y, m, d] = f.split('-').map(Number); const dt = new Date(y, m - 1, d);
  const man = new Date(TY, TM, today.getDate() + 1);
  if(f === iso(today)) return 'hoy'; if(f === iso(man)) return 'mañana';
  return dt.toLocaleDateString('es-ES', {weekday: 'short', day: 'numeric', month: 'short'}).replace(/\./g, ''); };
function filaMini(titulo, sub, importe, cls, onClick){
  const b = document.createElement(onClick ? 'button' : 'div'); if(onClick){ b.type = 'button'; b.addEventListener('click', onClick); }
  b.className = 'mini' + (cls ? ' ' + cls : '');
  b.innerHTML = '<span class="what"><strong></strong><span></span></span><span class="num"></span>';
  b.querySelector('strong').textContent = titulo; b.querySelector('.what span').textContent = sub; b.querySelector('.num').textContent = importe;
  return b;
}
function pintarPendientes(items){
  const pend = isDemo ? [] : Object.entries(items).filter(([, v]) => isMov(v) && v.pendiente).sort((a, b) => a[1].fecha.localeCompare(b[1].fecha));
  $('pendPanel').hidden = !pend.length;
  const box = $('pendList'); box.innerHTML = '';
  pend.slice(0, 6).forEach(([id, v]) => box.appendChild(filaMini(v.nota || catName(v.cat, v.k), fechaCorta(v.fecha) + ' · toca para confirmar', '≈ ' + eur.format(amt(v)), 'pend', () => editar(id))));
  if(pend.length > 6) box.appendChild(filaMini('Y ' + (pend.length - 6) + ' más', 'Verlos en Movimientos', '', '', () => { filt.tipo = 'pend'; filt.ambito = 'todo'; $('fTipo').value = 'pend'; $('fAmbito').value = 'todo'; irA('movs'); render(); }));
}
function pintarProximos(){
  const panel = $('proxPanel'), box = $('proxList');
  if(isDemo || !fijos().length){ panel.hidden = true; return; }
  panel.hidden = false; box.innerHTML = '';
  const desde = iso(new Date(TY, TM, today.getDate() + 1));
  const semana = fijosPendientes(desde, iso(new Date(TY, TM, today.getDate() + 7)));
  const gas = semana.filter(p => p.tipo === 'gasto').reduce((a, p) => a + p.importe, 0);
  $('proxTot').textContent = gas ? eur.format(gas) + ' en cargos' : '';
  semana.forEach(p => box.appendChild(filaMini(p.f.nota, cap(fechaCorta(p.fecha)) + ' · ' + (p.tipo === 'ingreso' ? 'Ingreso' : catName(p.f.cat)) + (p.f.variable ? ' · importe aproximado' : ''),
    (p.tipo === 'ingreso' ? '+' : '') + (p.f.variable ? '≈ ' : '') + eur.format(p.importe), p.tipo === 'ingreso' ? 'ing' : '', () => abrirFijos(p.f.id))));
  if(!semana.length){
    const sig = fijosPendientes(desde, iso(new Date(TY + 1, TM, today.getDate() + 1)))[0];
    box.innerHTML = '<p class="empty">Nada en los próximos 7 días.' + (sig ? ' El siguiente: <b>' + esc(sig.f.nota) + '</b>, ' + esc(fechaCorta(sig.fecha)) + ', ' + (sig.f.variable ? '≈ ' : '') + eur.format(sig.importe) + '.' : '') + '</p>';
  }
}

/* ---------- Pestañas ---------- */
let pestana = 'inicio';
try{ pestana = localStorage.getItem('mg_tab') || 'inicio'; }catch(e){}
function irA(t){
  if(!document.getElementById('tab-' + t)) t = 'inicio';
  pestana = t; recordar('mg_tab', t);
  document.querySelectorAll('.tab').forEach(el => el.hidden = el.dataset.tab !== t);
  document.querySelectorAll('.tabbar button').forEach(b => { if(b.dataset.go === t) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  $('monthNav').hidden = t === 'ajustes';
  window.scrollTo(0, 0);
}
document.querySelectorAll('.tabbar button').forEach(b => b.addEventListener('click', () => irA(b.dataset.go)));
irA(pestana);
$('openConexion').addEventListener('click', () => $('sync').click());

/* ---------- Aviso de exportación anual (1 al 7 de enero) ---------- */
function pintarAvisoExport(items){
  const ano = TY - 1;
  const visible = !isDemo && TM === 0 && today.getDate() <= 7
    && Number(store.S.settings.avisoExportCerrado || 0) < ano
    && Object.values(items).some(v => isMov(v) && v.fecha.startsWith(ano + '-'));
  $('avisoExport').hidden = !visible;
  if(!visible) return;
  $('avisoExportTxt').innerHTML = 'Empieza ' + TY + ': descarga el Excel de ' + ano + ' y guárdalo en tu ordenador o en la nube.<small>Así tendrás el año completo con sus gráficos aunque cambies de móvil o de app.</small>';
  $('avisoExportBtn').textContent = 'Descargar Excel de ' + ano;
}
$('avisoExportBtn').addEventListener('click', () => {
  const ano = TY - 1;
  exportarExcel('ano', ano, 11);
  store.setSettings({avisoExportCerrado: ano});
});
$('avisoExportX').addEventListener('click', () => {
  store.setSettings({avisoExportCerrado: TY - 1});
  toast('Aviso cerrado. Puedes exportar cuando quieras desde Informes.');
});

/* ---------- Avisos de cierre ---------- */
function hasData(items, prefix){ return Object.values(items).some(v => isMov(v) && v.fecha.startsWith(prefix)); }
function renderBanners(items){
  const box = $('banners'); box.innerHTML = '';
  if(isDemo || !store.S.ready) return;
  const S = store.S.settings;
  const dim = new Date(TY, TM + 1, 0).getDate();
  const endOfMonth = today.getDate() >= dim - 2;
  const out = [];
  if(TM === 11 && endOfMonth && hasData(items, String(TY))){
    out.push({t:'Se acaba ' + TY + '. Así queda tu año.', s:'Resumen provisional hasta hoy', go:() => showYear(TY)});
  } else if(hasData(items, String(TY - 1)) && Number(S.vistoAno || 0) < TY - 1){
    out.push({t:'Ya tienes el cierre de ' + (TY - 1) + '.', s:'Gastos, ingresos y ahorro de todo el año', go:() => showYear(TY - 1), mark:{vistoAno: TY - 1}});
  }
  const p = new Date(TY, TM - 1, 1), pym = ymOf(p.getFullYear(), p.getMonth());
  if(endOfMonth && hasData(items, ymOf(TY, TM))){
    out.push({t:'Se acaba ' + monthLong(TY, TM) + '. Mira cómo cierra el mes.', s:'Resumen provisional hasta hoy', go:() => showMonth(TY, TM)});
  } else if(hasData(items, pym) && String(S.vistoMes || '') < pym){
    out.push({t:'Ya tienes el cierre de ' + monthLong(p.getFullYear(), p.getMonth()) + '.', s:'Cómo te fue el mes y en qué se fue el dinero', go:() => showMonth(p.getFullYear(), p.getMonth()), mark:{vistoMes: pym}});
  }
  out.forEach(b => {
    const el = document.createElement('div'); el.className = 'banner'; el.setAttribute('role', 'status');
    el.innerHTML = '<p></p><button class="go" type="button">Ver resumen</button>' + (b.mark ? '<button class="x" type="button" aria-label="Ocultar aviso">✕</button>' : '');
    el.querySelector('p').innerHTML = esc(b.t) + '<small>' + esc(b.s) + '</small>';
    el.querySelector('.go').addEventListener('click', () => { b.go(); if(b.mark) store.setSettings(b.mark); });
    const x = el.querySelector('.x'); if(x) x.addEventListener('click', () => store.setSettings(b.mark));
    box.appendChild(el);
  });
}

/* ---------- Resúmenes ---------- */
function deltaCell(cur, prev){
  if(!prev && !cur) return '<td class="muted">–</td>';
  if(!prev) return '<td class="up">nuevo</td>';
  const d = cur - prev;
  if(Math.abs(d) < .5) return '<td class="muted">=</td>';
  return '<td class="' + (d > 0 ? 'up' : 'down') + '">' + (d > 0 ? '+' : '−') + eur0.format(Math.abs(d)).replace('-', '') + '</td>';
}
const kpi = (lbl, val, sub, cls) => '<div class="kpi"><span class="label">' + lbl + '</span><span class="num ' + (cls||'') + '">' + val + '</span>' + (sub ? '<span class="sub">' + sub + '</span>' : '') + '</div>';
function showMonth(y, m){ openOverlay(() => monthReport(y, m)); }
function showYear(y){ openOverlay(() => yearReport(y)); }

function monthReport(y, m){
  const items = currentItems();
  const st = monthStats(items, y, m);
  const p = new Date(y, m - 1, 1);
  const pst = monthStats(items, p.getFullYear(), p.getMonth());
  const pName = monthLong(p.getFullYear(), p.getMonth());
  const b = budgetVal();
  const anoTot = yearCatTotals(items, y, m);
  const hist = [];
  for(let k = 1; k <= 12 && hist.length < 3; k++){
    const d = new Date(y, m - k, 1);
    const s = monthStats(items, d.getFullYear(), d.getMonth());
    if(s.n) hist.push(s.total);
  }
  const histAvg = hist.length ? hist.reduce((a,c) => a + c, 0) / hist.length : 0;
  const pv = prevision(st);
  let state = verdictState(st);
  if(pv && pv.ingEsp > 0){ state = pv.ahorroPrev < 0 ? 'bad' : pv.ahorroPrev / pv.ingEsp < .1 ? 'mid' : (b && pv.proj > b ? 'mid' : 'good'); }
  const pasadas = CAT.filter(c => { const u = catUso(c, st, anoTot); return u && u.p > 1 && (c.periodo === 'mes' || st.cats[c.id]); });

  const s = [];
  if(!st.n && !st.hasIng) s.push('No apuntaste movimientos en ' + monthLong(y, m) + '.');
  else {
    if(st.hasIng){
      const save = st.ing - st.total;
      s.push(save >= 0
        ? (st.complete ? 'Ahorraste ' : 'Llevas ahorrados ') + '<b>' + eur.format(save) + '</b>' + (st.ing > 0 ? ', el ' + pct(save / st.ing * 100) + ' de lo que ingresaste.' : '.')
        : 'Gastaste <b>' + eur.format(-save) + '</b> más de lo que ingresaste.');
    }
    if(b) s.push(st.total <= b
      ? (st.complete ? 'Cerraste dentro del presupuesto, con ' : 'Vas dentro del presupuesto, con ') + '<b>' + eur.format(b - st.total) + '</b> de margen.'
      : 'Te pasaste <b>' + eur.format(st.total - b) + '</b> del presupuesto.');
    if(pasadas.length) s.push('Por encima de su presupuesto: ' + pasadas.map(c => esc(c.nombre) + (c.periodo === 'ano' ? ' (del año)' : '')).join(', ') + '.');
    if(pst.n && st.complete && st.n){
      const d = (st.total - pst.total) / pst.total * 100;
      s.push(Math.abs(d) < 1 ? 'Gastaste lo mismo que en ' + pName + '.' : 'Gastaste un ' + pct(Math.abs(d)) + (d > 0 ? ' más' : ' menos') + ' que en ' + pName + '.');
    }
    const ups = Object.keys(Object.assign({}, st.cats, pst.cats)).map(c => [c, (st.cats[c]||0) - (pst.cats[c]||0)]).sort((a,b2) => b2[1] - a[1]);
    if(pst.n && ups.length && ups[0][1] >= 10) s.push('Donde más subió: ' + esc(catName(ups[0][0])) + ' (+' + eur0.format(ups[0][1]) + ').');
    if(pv && (pv.ingPend || pv.gasPend)) s.push('Si se cumple lo previsto (' + [pv.ingPend ? eur.format(pv.ingPend) + ' de ingresos' : '', pv.gasPend ? eur.format(pv.gasPend) + ' de fijos' : ''].filter(Boolean).join(' y ') + ' por llegar, y tu ritmo de gasto), cerrarías el mes con unos <b>' + eur.format(pv.proj) + '</b> de gasto' + (pv.ingEsp ? ' y un ahorro de <b>' + eur.format(pv.ahorroPrev) + '</b>' : '') + '.');
    if(!st.hasIng && !b && !(pv && pv.ingPend)) s.push('Apunta tus ingresos y un presupuesto para ver si el mes cierra en verde.');
    const porConf = st.rows.filter(([, v]) => v.pendiente).length;
    if(porConf) s.push(porConf === 1 ? 'Hay 1 recibo con el importe por confirmar.' : 'Hay ' + porConf + ' recibos con el importe por confirmar.');
  }

  const save = st.hasIng ? st.ing - st.total : null;
  let k = '';
  k += kpi('Gastos', eur.format(st.total), st.n + (st.n === 1 ? ' movimiento' : ' movimientos'));
  k += kpi('Ingresos', st.hasIng ? eur.format(st.ing) : '–', st.hasIng ? st.ingRows.length + (st.ingRows.length === 1 ? ' entrada' : ' entradas') : 'Sin apuntar');
  k += kpi('Ahorro', save == null ? '–' : eur.format(save), save != null && st.ing > 0 ? pct(save / st.ing * 100) + ' de los ingresos' : '', save == null ? '' : save < 0 ? 'neg' : 'pos');
  k += kpi('Presupuesto', b ? eur.format(b) : '–', b ? (st.total <= b ? 'Usado el ' + pct(st.total / b * 100) : 'Superado') : 'Sin presupuesto', b && st.total > b ? 'neg' : '');
  k += kpi('Media diaria', st.n ? eur.format(st.total / st.elapsed) : '–', st.complete ? st.dim + ' días' : st.elapsed + ' días hasta hoy');
  k += kpi('Media 3 meses', histAvg ? eur.format(histAvg) : '–', histAvg && st.n ? (st.total > histAvg ? '+' : '−') + eur0.format(Math.abs(st.total - histAvg)) + ' este mes' : 'Meses anteriores');

  let cats = '';
  const keys = [...new Set(Object.keys(st.cats).concat(Object.keys(pst.cats)).concat(CAT.filter(c => c.presu && !c.oculta).map(c => c.id)))].sort((a,b2) => (st.cats[b2]||0) - (st.cats[a]||0));
  if(keys.length){
    cats = '<div class="sec"><h3>Por categoría</h3><div class="tblwrap"><table class="tbl"><thead><tr><th>Categoría</th><th>Este mes</th><th>Presupuesto</th><th>vs ' + esc(pName) + '</th></tr></thead><tbody>' +
      keys.map(c => { const u = catUso(catOf(c), st, anoTot);
        return '<tr><td>' + esc(catName(c)) + '</td><td>' + eur.format(st.cats[c]||0) + '</td><td class="' + (u ? (u.p > 1 ? 'up' : u.p > .85 ? 'warn' : 'down') : 'muted') + '">' + (u ? pct(u.p * 100) + (catOf(c).periodo === 'ano' ? ' año' : '') : '–') + '</td>' + deltaCell(st.cats[c]||0, pst.cats[c]||0) + '</tr>'; }).join('') +
      '</tbody></table></div></div>';
  }
  let ings = '';
  if(st.hasIng){
    ings = '<div class="sec"><h3>Ingresos</h3><ul class="facts">' + Object.entries(st.ingCats).sort((a, c) => c[1] - a[1]).map(([c, v]) => '<li><span>' + esc(catName(c, 'ingreso')) + '</span><span>' + eur.format(v) + '</span></li>').join('') + '</ul></div>';
  }
  let pagos = '';
  const porPago = {};
  st.rows.forEach(([, v]) => { const kk = v.pago || '-'; porPago[kk] = (porPago[kk] || 0) + amt(v); });
  if(Object.keys(porPago).length > 1 || (Object.keys(porPago)[0] && Object.keys(porPago)[0] !== '-')){
    pagos = '<div class="sec"><h3>Cómo pagaste</h3><ul class="facts">' + Object.entries(porPago).sort((a, c) => c[1] - a[1]).map(([kk, v]) => '<li><span>' + esc(PAGO_NAME[kk] || 'Sin indicar') + '</span><span>' + eur.format(v) + (st.total ? ' · ' + pct(v / st.total * 100) : '') + '</span></li>').join('') + '</ul></div>';
  }
  const retMes = rowsOf(items, ymOf(y, m), isRet).reduce((a, [, v]) => a + amt(v), 0);
  const efecMes = st.rows.filter(([, v]) => v.pago === 'efectivo').reduce((a, [, v]) => a + amt(v), 0);
  let facts = '';
  if(st.n){
    const fd = f => { const [yy,mm,dd] = f.split('-').map(Number); return new Date(yy, mm-1, dd).toLocaleDateString('es-ES', {weekday:'long', day:'numeric'}); };
    const fijosMes = st.rows.filter(([, v]) => v.fijo).reduce((a, [, v]) => a + amt(v), 0);
    facts = '<div class="sec"><h3>Datos del mes</h3><ul class="facts">' +
      '<li><span>Gasto más grande</span><span>' + eur.format(amt(st.biggest)) + ' · ' + esc(st.biggest.nota || catName(st.biggest.cat)) + '</span></li>' +
      '<li><span>Día que más gastaste</span><span>' + esc(fd(st.topDay[0])) + ' · ' + eur.format(st.topDay[1]) + '</span></li>' +
      (fijosMes ? '<li><span>Gastos fijos</span><span>' + eur.format(fijosMes) + ' · ' + pct(fijosMes / st.total * 100) + '</span></li>' : '') +
      (retMes ? '<li><span>Sacado del cajero</span><span>' + eur.format(retMes) + ' · gastado en efectivo ' + eur.format(efecMes) + '</span></li>' : '') +
      '<li><span>Días sin gastos</span><span>' + (st.elapsed - new Set(st.rows.map(([, v]) => v.fecha)).size) + ' de ' + st.elapsed + '</span></li>' +
      '</ul></div>';
  }
  return shead('Resumen del mes', cap(monthYear(y, m))) +
    '<div>' + (state ? '<span class="pill" data-s="' + state + '"><i></i>' + STATE_TXT[state] + '</span>' : '') + (st.complete ? '' : '<span class="prov">Provisional: el mes aún no ha terminado</span>') + '</div>' +
    '<p class="verdict">' + s.join(' ') + '</p>' +
    '<div class="kpis">' + k + '</div>' + cats + ings + pagos + facts +
    (isDemo ? '' : '<div class="sbtns"><button class="primary" type="button" data-csv="mes|xlsx|' + y + '|' + m + '">Excel con gráficos</button><button class="ghost" type="button" data-csv="mes|mov|' + y + '|' + m + '">Movimientos en CSV</button></div>');
}

function yearReport(y){
  const items = currentItems();
  const b = budgetVal(), ba = budgetYear();
  const months = [];
  for(let m = 0; m < 12; m++) months.push(monthStats(items, y, m));
  const first = months.findIndex(s => s.n || s.hasIng);
  const lastIdx = y < TY ? 11 : y === TY ? TM : -1;
  const range = first < 0 ? [] : months.slice(first, lastIdx + 1);
  const total = range.reduce((a,s) => a + s.total, 0);
  const withInc = range.filter(s => s.hasIng);
  const incTot = withInc.reduce((a,s) => a + s.ing, 0);
  const saveTot = incTot - withInc.reduce((a,s) => a + s.total, 0);
  const avgMonth = range.length ? total / range.length : 0;
  const done = range.filter(s => s.complete && s.n);
  const best = done.slice().sort((a,c) => a.total - c.total)[0];
  const worst = done.slice().sort((a,c) => c.total - a.total)[0];
  const inBudget = b ? done.filter(s => s.total <= b).length : 0;
  let prevTot = 0, prevHas = false;
  if(range.length) for(let m = range[0].m; m <= range[range.length-1].m; m++){ const ps = monthStats(items, y - 1, m); prevTot += ps.total; if(ps.n) prevHas = true; }
  const cats = {};
  range.forEach(s => Object.entries(s.cats).forEach(([c,v]) => cats[c] = (cats[c]||0) + v));

  let state = '';
  if(withInc.length) state = saveTot < 0 ? 'bad' : (incTot > 0 && saveTot / incTot < .1) ? 'mid' : 'good';
  else if(ba) state = total > ba ? 'bad' : total > ba * .9 ? 'mid' : 'good';
  else if(b && done.length) state = inBudget === done.length ? 'good' : inBudget >= done.length / 2 ? 'mid' : 'bad';
  const stateTxt = {good:'Año en verde', mid:'Año ajustado', bad:'Año en rojo'}[state];
  const complete = y < TY;

  const s = [];
  if(!range.length) s.push('No hay movimientos apuntados en ' + y + '.');
  else {
    s.push((complete ? 'En ' + y + ' gastaste ' : 'En lo que va de ' + y + ' llevas gastados ') + '<b>' + eur.format(total) + '</b>, una media de <b>' + eur.format(avgMonth) + '</b> al mes.');
    if(withInc.length) s.push(saveTot >= 0
      ? 'Ahorraste <b>' + eur.format(saveTot) + '</b>' + (incTot > 0 ? ' (' + pct(saveTot / incTot * 100) + ' de tus ingresos)' : '') + (withInc.length < range.length ? ' en los ' + withInc.length + ' meses con ingresos apuntados.' : '.')
      : 'Gastaste <b>' + eur.format(-saveTot) + '</b> más de lo que ingresaste.');
    if(ba) s.push(total <= ba ? 'Del presupuesto anual de ' + eur0.format(ba) + ' te quedan <b>' + eur.format(ba - total) + '</b>.' : 'Has superado el presupuesto anual en <b>' + eur.format(total - ba) + '</b>.');
    if(b && done.length) s.push('Cumpliste el presupuesto mensual en ' + inBudget + ' de ' + done.length + (done.length === 1 ? ' mes cerrado.' : ' meses cerrados.'));
    if(prevHas && prevTot > 0){ const d = (total - prevTot) / prevTot * 100; s.push('Respecto a los mismos meses de ' + (y - 1) + ': ' + (d >= 0 ? '+' : '−') + pct(Math.abs(d)) + '.'); }
  }

  let k = '';
  k += kpi('Gastos', eur.format(total), range.length + (range.length === 1 ? ' mes' : ' meses'));
  k += kpi('Ingresos', withInc.length ? eur.format(incTot) : '–', withInc.length ? withInc.length + ' meses' : 'Sin apuntar');
  k += kpi('Ahorro', withInc.length ? eur.format(saveTot) : '–', withInc.length && incTot > 0 ? pct(saveTot / incTot * 100) + ' de los ingresos' : '', withInc.length ? (saveTot < 0 ? 'neg' : 'pos') : '');
  k += kpi(ba ? 'Presupuesto anual' : 'Media mensual', ba ? eur0.format(ba) : (range.length ? eur.format(avgMonth) : '–'), ba ? 'Usado el ' + pct(total / ba * 100) : (b ? 'Presupuesto ' + eur0.format(b) + '/mes' : ''), ba && total > ba ? 'neg' : '');
  k += kpi('Mes más barato', best ? eur.format(best.total) : '–', best ? monthLong(y, best.m) : 'Sin meses cerrados');
  k += kpi('Mes más caro', worst ? eur.format(worst.total) : '–', worst ? monthLong(y, worst.m) : '');

  const maxV = Math.max(b, ...months.map(s => Math.max(s.total, s.ing)), 1);
  let chart = '<div class="sec"><h3>Gastos e ingresos por mes</h3><div class="ychart" role="img" aria-label="Gastos e ingresos de cada mes de ' + y + '">';
  months.forEach(s => {
    chart += '<div class="b"' + (b && s.total > b ? ' data-over' : '') + (!s.complete && !isFuture(y, s.m) ? ' data-prov' : '') + ' title="' + esc(monthLong(y, s.m)) + ': gastos ' + eur.format(s.total) + (s.hasIng ? ', ingresos ' + eur.format(s.ing) : '') + '"><i style="height:' + (s.total / maxV * 100) + '%"></i>' + (s.hasIng ? '<em style="bottom:' + (s.ing / maxV * 100) + '%"></em>' : '') + '</div>';
  });
  if(b) chart += '<div class="bl" style="bottom:' + (b / maxV * 100) + '%"><span>' + eur0.format(b) + '</span></div>';
  chart += '</div><div class="ylab">' + months.map(s => '<span>' + new Date(y, s.m, 1).toLocaleDateString('es-ES', {month:'short'}).replace('.', '') + '</span>').join('') + '</div>';
  chart += '<div class="legend"><span><i></i>Gastos</span>' + (b ? '<span><i class="w"></i>Por encima del presupuesto</span><span><i class="d"></i>Presupuesto mensual</span>' : '') + (withInc.length ? '<span><i class="g"></i>Ingresos</span>' : '') + '</div></div>';

  let tbl = '';
  if(range.length){
    tbl = '<div class="sec"><h3>Mes a mes</h3><div class="tblwrap"><table class="tbl"><thead><tr><th>Mes</th><th>Gastos</th><th>Ingresos</th><th>Ahorro</th></tr></thead><tbody>' +
      range.map(s => { const sv = s.hasIng ? s.ing - s.total : null;
        return '<tr><td>' + esc(cap(monthLong(y, s.m))) + (s.complete ? '' : ' *') + '</td><td>' + eur.format(s.total) + '</td><td>' + (s.hasIng ? eur.format(s.ing) : '–') + '</td><td class="' + (sv == null ? 'muted' : sv < 0 ? 'up' : 'down') + '">' + (sv == null ? '–' : eur.format(sv)) + '</td></tr>'; }).join('') +
      '</tbody></table></div>' + (range.some(s => !s.complete) ? '<p class="prov" style="margin:8px 0 0">* Mes en curso</p>' : '') + '</div>';
  }
  let ct = '';
  const ck = [...new Set(Object.keys(cats).concat(CAT.filter(c => c.presu && !c.oculta).map(c => c.id)))].map(c => [c, cats[c] || 0]).sort((a,c) => c[1] - a[1]);
  if(ck.length){
    ct = '<div class="sec"><h3>Por categoría</h3><div class="tblwrap"><table class="tbl"><thead><tr><th>Categoría</th><th>Total</th><th>Al mes</th><th>Presupuesto</th></tr></thead><tbody>' +
      ck.map(([c,v]) => { const cc = catOf(c); let pres = '–', cls = 'muted';
        if(cc && cc.presu){ const lim = cc.periodo === 'ano' ? cc.presu : cc.presu * range.length; const p = lim ? v / lim : 0; pres = pct(p * 100) + ' de ' + eur0.format(lim); cls = p > 1 ? 'up' : p > .85 ? 'warn' : 'down'; }
        return '<tr><td>' + esc(catName(c)) + '</td><td>' + eur.format(v) + '</td><td>' + eur.format(range.length ? v / range.length : 0) + '</td><td class="' + cls + '">' + pres + '</td></tr>'; }).join('') +
      '</tbody></table></div><p class="prov" style="margin:8px 0 0">En las categorías con presupuesto mensual se compara con ese presupuesto por el número de meses.</p></div>';
  }
  return shead('Resumen del año', String(y)) +
    '<div>' + (state ? '<span class="pill" data-s="' + state + '"><i></i>' + stateTxt + '</span>' : '') + (complete ? '' : '<span class="prov">Provisional: el año aún no ha terminado</span>') + '</div>' +
    '<p class="verdict">' + s.join(' ') + '</p>' +
    '<div class="kpis">' + k + '</div>' + chart + tbl + ct +
    (isDemo ? '' : '<div class="sbtns"><button class="primary" type="button" data-csv="ano|xlsx|' + y + '|0">Excel con gráficos</button><button class="ghost" type="button" data-csv="ano|res|' + y + '">Resumen por meses en CSV</button><button class="ghost" type="button" data-csv="ano|mov|' + y + '">Movimientos en CSV</button></div>');
}
$('openMonth').addEventListener('click', () => showMonth(view.y, view.m));
$('openYear').addEventListener('click', () => showYear(view.y));

/* ---------- Exportar CSV ---------- */
const cell = s => { s = String(s == null ? '' : s); return /[";\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const dec = n => (Math.round(n * 100) / 100).toFixed(2).replace('.', ',');
function csvMovimientos(lista){
  const lines = [['Fecha','Tipo','Categoría','Concepto','Forma de pago','Importe (€)','Fijo'].join(';')];
  lista.slice().sort((a,b) => a.fecha.localeCompare(b.fecha) || (a.creado||0) - (b.creado||0)).forEach(v => {
    const [yy,mm,dd] = v.fecha.split('-');
    lines.push([dd + '/' + mm + '/' + yy, TIPO_TXT[tipoDe(v)], v.k === 'retirada' ? '' : catName(v.cat, v.k), v.nota || '', PAGO_NAME[v.pago] || '', dec(amt(v)), v.fijo ? (v.pendiente ? 'Sí (por confirmar)' : 'Sí') : ''].map(cell).join(';'));
  });
  return lines;
}
function buildCsv(rango, tipo, y, m){
  const items = currentItems();
  const all = Object.values(items).filter(isMov);
  let prefix = '', name = '';
  if(rango === 'mes'){ prefix = ymOf(y, m); name = prefix; }
  else if(rango === 'ano'){ prefix = String(y); name = String(y); }
  else name = 'todo';
  if(tipo === 'mov'){
    const sel = all.filter(v => v.fecha.startsWith(prefix));
    return {name: 'gastos-' + name + '.csv', csv: csvMovimientos(sel), count: sel.length};
  }
  let list = [];
  if(rango === 'mes') list = [[y, m]];
  else if(rango === 'ano'){ for(let k = 0; k < 12; k++) if(!isFuture(y, k)) list.push([y, k]); while(list.length > 1 && !hasData(items, ymOf(list[0][0], list[0][1]))) list.shift(); }
  else {
    const firstF = all.map(v => v.fecha).sort()[0];
    if(firstF){ let [fy, fm] = firstF.split('-').map(Number); fm--; while(!isFuture(fy, fm)){ list.push([fy, fm]); fm++; if(fm > 11){ fm = 0; fy++; } } }
  }
  const b = budgetVal();
  const usadas = new Set(all.filter(isGasto).map(v => v.cat));
  const catCols = CAT.filter(c => !c.oculta || usadas.has(c.id));
  if(tipo === 'pre'){
    const lines = [['Mes','Categoría','Periodo del presupuesto','Presupuesto (€)','Gastado en el mes (€)','Acumulado en el año (€)','Usado (%)','Estado'].join(';')];
    list.forEach(([yy, mm]) => {
      const st = monthStats(items, yy, mm), anoTot = yearCatTotals(items, yy, mm);
      const fila = (nombre, periodo, presu, mes, ano) => {
        const usado = periodo === 'Año' ? ano : mes; const p = presu ? usado / presu * 100 : null;
        lines.push([ymOf(yy, mm), nombre, periodo, presu ? dec(presu) : '', dec(mes), dec(ano), p == null ? '' : dec(p), p == null ? 'Sin presupuesto' : p > 100 ? 'Superado' : p > 85 ? 'Cerca del límite' : 'Dentro'].map(cell).join(';'));
      };
      const anoTotal = Object.values(anoTot).reduce((a, c) => a + c, 0);
      if(b) fila('Total', 'Mes', b, st.total, anoTotal);
      if(budgetYear()) fila('Total', 'Año', budgetYear(), st.total, anoTotal);
      catCols.forEach(c => fila(c.nombre, c.presu ? (c.periodo === 'ano' ? 'Año' : 'Mes') : '', c.presu, st.cats[c.id] || 0, anoTot[c.id] || 0));
    });
    return {name: 'gastos-presupuestos-' + name + '.csv', csv: lines, count: list.length};
  }
  const lines = [['Mes','Ingresos (€)','Gastos (€)','Ahorro (€)','Tasa de ahorro (%)','Presupuesto mensual (€)','Diferencia con presupuesto (€)','Gastos fijos (€)','Movimientos'].concat(catCols.map(c => c.nombre + ' (€)')).join(';')];
  list.forEach(([yy, mm]) => {
    const st = monthStats(items, yy, mm);
    const fijosMes = st.rows.filter(([, v]) => v.fijo).reduce((a, [, v]) => a + amt(v), 0);
    lines.push([ymOf(yy, mm), dec(st.ing), dec(st.total), dec(st.ing - st.total), st.ing ? dec((st.ing - st.total) / st.ing * 100) : '', b ? dec(b) : '', b ? dec(b - st.total) : '', dec(fijosMes), st.n + st.ingRows.length]
      .concat(catCols.map(c => dec(st.cats[c.id] || 0))).map(cell).join(';'));
  });
  return {name: 'gastos-resumen-' + name + '.csv', csv: lines, count: list.length};
}
function pintarNotaExport(){
  const t = (document.querySelector('input[name="tipo"]:checked') || {}).value;
  $('expNote').textContent = isDemo ? 'Cuando apuntes tu primer movimiento podrás descargar tus datos.'
    : t === 'xlsx' ? 'Un Excel con hoja de resumen y gráficos, y hojas con movimientos, evolución, categorías, presupuestos y formas de pago. Se abre en Excel, Google Sheets y las apps del móvil.'
    : 'Separado por punto y coma y con coma decimal, para abrirlo directamente en Excel.';
  $('expBtn').textContent = t === 'xlsx' ? 'Descargar Excel' : 'Descargar CSV';
}
document.querySelectorAll('input[name="tipo"]').forEach(r => r.addEventListener('change', pintarNotaExport));
function doExport(rango, tipo, y, m){
  if(tipo === 'xlsx'){ exportarExcel(rango, y, m); return; }
  if(isDemo){ toast('Apunta tu primer movimiento para poder exportar.'); return; }
  y = Number(y); m = Number(m);
  const r = buildCsv(rango, tipo, y, m);
  if(!r.count){ toast('No hay datos en ese periodo.'); return; }
  descargar(r.name, '﻿' + r.csv.join('\r\n') + '\r\n', 'text/csv;charset=utf-8');
  toast('Descargado: ' + r.name);
}
function descargar(nombre, texto, tipo){
  const url = URL.createObjectURL(new Blob([texto], {type: tipo}));
  const a = Object.assign(document.createElement('a'), {href: url, download: nombre});
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
$('expBtn').addEventListener('click', () => {
  doExport(document.querySelector('input[name="rango"]:checked').value, document.querySelector('input[name="tipo"]:checked').value, view.y, view.m);
});

/* ---------- Excel con gráficos (generado en el dispositivo, sin librerías) ---------- */
const XL = (() => {
  const enc = new TextEncoder();
  const xe = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  const colL = n => { let s = ''; n++; while(n){ const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };
  const ref = (c, r) => colL(c) + (r + 1);
  const aref = (c, r) => '$' + colL(c) + '$' + (r + 1);
  const q = name => "'" + name.replace(/'/g, "''") + "'";
  const serial = f => { const [y, m, d] = f.split('-').map(Number); return (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000; };
  const r2 = n => Math.round(n * 100) / 100;

  /* ZIP sin compresión */
  const CRC = (() => { const t = new Uint32Array(256); for(let n = 0; n < 256; n++){ let c = n; for(let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = b => { let c = 0xFFFFFFFF; for(let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  function zip(files){
    const partes = [], central = []; let off = 0;
    const d = new Date(), dt = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xFFFF, dd = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF;
    files.forEach(([name, txt]) => {
      const nb = enc.encode(name), data = enc.encode(txt), crc = crc32(data);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
      h.setUint16(10, dt, true); h.setUint16(12, dd, true); h.setUint32(14, crc, true); h.setUint32(18, data.length, true); h.setUint32(22, data.length, true);
      h.setUint16(26, nb.length, true); h.setUint16(28, 0, true);
      partes.push(new Uint8Array(h.buffer), nb, data);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
      c.setUint16(12, dt, true); c.setUint16(14, dd, true); c.setUint32(16, crc, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true);
      c.setUint16(28, nb.length, true); c.setUint32(42, off, true);
      central.push(new Uint8Array(c.buffer), nb);
      off += 30 + nb.length + data.length;
    });
    const csize = central.reduce((a, b) => a + b.length, 0);
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, csize, true); e.setUint32(16, off, true);
    const all = partes.concat(central, [new Uint8Array(e.buffer)]);
    const out = new Uint8Array(all.reduce((a, b) => a + b.length, 0)); let p = 0;
    all.forEach(b => { out.set(b, p); p += b.length; });
    return out;
  }

  /* Estilos */
  const S = {txt:0, head:1, eur:2, pct:3, date:4, title:5, note:6, bold:7, kLab:8, kEur:9, kPct:10, int:11, tLab:12, tEur:13, tPct:14, dm:15, kInt:16, sec:17};
  const STYLES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<numFmts count="4"><numFmt numFmtId="164" formatCode="#,##0.00\\ &quot;€&quot;"/><numFmt numFmtId="165" formatCode="0.0%"/><numFmt numFmtId="166" formatCode="dd/mm/yyyy"/><numFmt numFmtId="167" formatCode="dd/mm"/></numFmts>' +
    '<fonts count="8"><font><sz val="10"/><color rgb="FF1B2433"/><name val="Arial"/><family val="2"/></font>' +
    '<font><b/><sz val="10"/><color rgb="FF1B2433"/><name val="Arial"/><family val="2"/></font>' +
    '<font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Arial"/><family val="2"/></font>' +
    '<font><b/><sz val="18"/><color rgb="FF2F527F"/><name val="Arial"/><family val="2"/></font>' +
    '<font><i/><sz val="9"/><color rgb="FF5E6B7E"/><name val="Arial"/><family val="2"/></font>' +
    '<font><b/><sz val="14"/><color rgb="FF1B2433"/><name val="Arial"/><family val="2"/></font>' +
    '<font><sz val="9"/><color rgb="FF5E6B7E"/><name val="Arial"/><family val="2"/></font>' +
    '<font><b/><sz val="12"/><color rgb="FF2F527F"/><name val="Arial"/><family val="2"/></font></fonts>' +
    '<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FF2F527F"/><bgColor indexed="64"/></patternFill></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FFF3F5F8"/><bgColor indexed="64"/></patternFill></fill></fills>' +
    '<borders count="3"><border><left/><right/><top/><bottom/><diagonal/></border>' +
    '<border><left/><right/><top/><bottom style="thin"><color rgb="FFD5DCE6"/></bottom><diagonal/></border>' +
    '<border><left/><right/><top style="thin"><color rgb="FF2F527F"/></top><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="18">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="2" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>' +
    '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="left"/></xf>' +
    '<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
    '<xf numFmtId="0" fontId="4" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
    '<xf numFmtId="0" fontId="6" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf>' +
    '<xf numFmtId="164" fontId="5" fillId="3" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1"/>' +
    '<xf numFmtId="165" fontId="5" fillId="3" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1"/>' +
    '<xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="2" xfId="0" applyFont="1" applyBorder="1"/>' +
    '<xf numFmtId="164" fontId="1" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/>' +
    '<xf numFmtId="165" fontId="1" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/>' +
    '<xf numFmtId="167" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="left"/></xf>' +
    '<xf numFmtId="3" fontId="5" fillId="3" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1"/>' +
    '<xf numFmtId="0" fontId="7" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1"/>' +
    '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

  /* Hoja: celdas como {v, f, s}. Un valor string es texto; número, número; f es la fórmula y v su valor ya calculado. */
  function hoja(nombre){
    const rows = [];
    return {nombre, rows, cols: [], freeze: 0, filtro: null, merges: [], drawing: false,
      set(c, r, cell){ (rows[r] = rows[r] || [])[c] = cell; },
      row(r, c0, cells){ cells.forEach((x, i) => { if(x !== undefined && x !== null) this.set(c0 + i, r, x); }); }};
  }
  function cellXml(c, r, x){
    if(typeof x !== 'object') x = {v: x};
    const s = x.s ? ' s="' + x.s + '"' : '';
    const at = ref(c, r);
    if(x.f){
      const isStr = typeof x.v === 'string';
      return '<c r="' + at + '"' + s + (isStr ? ' t="str"' : '') + '><f>' + xe(x.f) + '</f><v>' + xe(isStr ? x.v : (isFinite(x.v) ? x.v : 0)) + '</v></c>';
    }
    if(x.v === '' || x.v == null) return x.s ? '<c r="' + at + '"' + s + '/>' : '';
    if(typeof x.v === 'number') return '<c r="' + at + '"' + s + '><v>' + (isFinite(x.v) ? x.v : 0) + '</v></c>';
    return '<c r="' + at + '"' + s + ' t="inlineStr"><is><t xml:space="preserve">' + xe(x.v) + '</t></is></c>';
  }
  function sheetXml(h, tab){
    let x = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">';
    x += '<sheetViews><sheetView workbookViewId="0"' + (tab ? ' tabSelected="1"' : '') + ' showGridLines="' + (h.grid === false ? 0 : 1) + '">' +
      (h.freeze ? '<pane ySplit="' + h.freeze + '" topLeftCell="A' + (h.freeze + 1) + '" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A' + (h.freeze + 1) + '" sqref="A' + (h.freeze + 1) + '"/>' : '') +
      '</sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/>';
    if(h.cols.length) x += '<cols>' + h.cols.map((w, i) => w ? '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>' : '').join('') + '</cols>';
    x += '<sheetData>';
    h.rows.forEach((row, r) => {
      if(!row) return;
      const ht = h.alto && h.alto[r] ? ' ht="' + h.alto[r] + '" customHeight="1"' : '';
      x += '<row r="' + (r + 1) + '"' + ht + '>' + row.map((cell, c) => cell === undefined ? '' : cellXml(c, r, cell)).join('') + '</row>';
    });
    x += '</sheetData>';
    if(h.filtro) x += '<autoFilter ref="' + h.filtro + '"/>';
    if(h.merges.length) x += '<mergeCells count="' + h.merges.length + '">' + h.merges.map(m => '<mergeCell ref="' + m + '"/>').join('') + '</mergeCells>';
    x += '<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>';
    if(h.drawing) x += '<drawing r:id="rId1"/>';
    return x + '</worksheet>';
  }

  /* Gráficos */
  const A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
  const fill = col => '<c:spPr><a:solidFill><a:srgbClr val="' + col + '"/></a:solidFill></c:spPr>';
  const strCache = vals => '<c:strCache><c:ptCount val="' + vals.length + '"/>' + vals.map((v, i) => '<c:pt idx="' + i + '"><c:v>' + xe(v) + '</c:v></c:pt>').join('') + '</c:strCache>';
  const numCache = vals => '<c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="' + vals.length + '"/>' + vals.map((v, i) => '<c:pt idx="' + i + '"><c:v>' + r2(v) + '</c:v></c:pt>').join('') + '</c:numCache>';
  const serie = (i, s, cat, extra) => '<c:ser><c:idx val="' + i + '"/><c:order val="' + i + '"/><c:tx><c:strRef><c:f>' + xe(s.nameRef) + '</c:f>' + strCache([s.name]) + '</c:strRef></c:tx>' +
    (extra.pre || '') + '<c:cat><c:strRef><c:f>' + xe(cat.ref) + '</c:f>' + strCache(cat.vals) + '</c:strRef></c:cat><c:val><c:numRef><c:f>' + xe(s.ref) + '</c:f>' + numCache(s.vals) + '</c:numRef></c:val>' + (extra.post || '') + '</c:ser>';
  const txt = (sz, b, col) => '<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="' + sz + '" b="' + (b ? 1 : 0) + '"><a:solidFill><a:srgbClr val="' + (col || '3A4659') + '"/></a:solidFill><a:latin typeface="Arial"/></a:defRPr></a:pPr><a:endParaRPr lang="es-ES"/></a:p></c:txPr>';
  const titulo = t => '<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1300" b="1"><a:solidFill><a:srgbClr val="1B2433"/></a:solidFill><a:latin typeface="Arial"/></a:defRPr></a:pPr><a:r><a:rPr lang="es-ES" sz="1300" b="1"><a:solidFill><a:srgbClr val="1B2433"/></a:solidFill><a:latin typeface="Arial"/></a:rPr><a:t>' + xe(t) + '</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>';
  const ejes = (horiz) => '<c:catAx><c:axId val="111"/><c:scaling><c:orientation val="' + (horiz ? 'maxMin' : 'minMax') + '"/></c:scaling><c:delete val="0"/><c:axPos val="' + (horiz ? 'l' : 'b') + '"/><c:numFmt formatCode="General" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="low"/><c:spPr><a:ln w="9525"><a:solidFill><a:srgbClr val="C9D1DC"/></a:solidFill></a:ln></c:spPr>' + txt(900) + '<c:crossAx val="222"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>' +
    '<c:valAx><c:axId val="222"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="' + (horiz ? 'b' : 'l') + '"/><c:majorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="E3E8EF"/></a:solidFill></a:ln></c:spPr></c:majorGridlines><c:numFmt formatCode="#,##0 &quot;€&quot;" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:ln><a:noFill/></a:ln></c:spPr>' + txt(900) + '<c:crossAx val="111"/><c:crosses val="' + (horiz ? 'autoZero' : 'autoZero') + '"/><c:crossBetween val="between"/></c:valAx>';
  const envoltorio = (t, plot, leyenda) => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" ' + A + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><c:date1904 val="0"/><c:lang val="es-ES"/><c:roundedCorners val="0"/>' +
    '<c:chart>' + titulo(t) + '<c:autoTitleDeleted val="0"/><c:plotArea><c:layout/>' + plot + '</c:plotArea>' + (leyenda ? '<c:legend><c:legendPos val="' + leyenda + '"/><c:overlay val="0"/>' + txt(900) + '</c:legend>' : '') + '<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart>' +
    '<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="D5DCE6"/></a:solidFill></a:ln></c:spPr>' + txt(1000) + '</c:chartSpace>';
  function barras(o){ // o: {titulo, cat, series:[{name,nameRef,ref,vals,color}], horiz, labels}
    const dl = o.labels ? '<c:dLbls><c:numFmt formatCode="#,##0 &quot;€&quot;" sourceLinked="0"/><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>' + txt(800) + '<c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>' : '';
    const ss = o.series.map((s, i) => serie(i, s, o.cat, {pre: fill(s.color) + '<c:invertIfNegative val="0"/>' + dl})).join('');
    return envoltorio(o.titulo, '<c:barChart><c:barDir val="' + (o.horiz ? 'bar' : 'col') + '"/><c:grouping val="clustered"/><c:varyColors val="0"/>' + ss + '<c:gapWidth val="' + (o.gap || 70) + '"/><c:overlap val="' + (o.overlap || -10) + '"/><c:axId val="111"/><c:axId val="222"/></c:barChart>' + ejes(o.horiz), o.series.length > 1 ? 'b' : null);
  }
  function lineas(o){
    const ss = o.series.map((s, i) => serie(i, s, o.cat, {pre: '<c:spPr><a:ln w="' + (s.dash ? 19050 : 28575) + '" cap="rnd"><a:solidFill><a:srgbClr val="' + s.color + '"/></a:solidFill>' + (s.dash ? '<a:prstDash val="dash"/>' : '') + '<a:round/></a:ln></c:spPr>' +
      (s.dash ? '<c:marker><c:symbol val="none"/></c:marker>' : '<c:marker><c:symbol val="circle"/><c:size val="5"/><c:spPr><a:solidFill><a:srgbClr val="' + s.color + '"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr></c:marker>'),
      post: '<c:smooth val="0"/>'})).join('');
    return envoltorio(o.titulo, '<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>' + ss + '<c:marker val="1"/><c:axId val="111"/><c:axId val="222"/></c:lineChart>' + ejes(false), o.series.length > 1 ? 'b' : null);
  }
  function tarta(o){ // o: {titulo, cat, serie, colores, donut}
    const dpts = o.cat.vals.map((_, i) => '<c:dPt><c:idx val="' + i + '"/><c:bubble3D val="0"/><c:spPr><a:solidFill><a:srgbClr val="' + o.colores[i % o.colores.length] + '"/></a:solidFill><a:ln w="12700"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:ln></c:spPr></c:dPt>').join('');
    const dl = '<c:dLbls><c:numFmt formatCode="0%" sourceLinked="0"/><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>' + txt(900, true, o.donut ? '3A4659' : 'FFFFFF') + (o.donut ? '' : '<c:dLblPos val="ctr"/>') + '<c:showLegendKey val="0"/><c:showVal val="0"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="1"/><c:showBubbleSize val="0"/><c:showLeaderLines val="' + (o.donut ? 1 : 0) + '"/></c:dLbls>';
    const s = serie(0, o.serie, o.cat, {pre: dpts + dl});
    const plot = o.donut ? '<c:doughnutChart><c:varyColors val="1"/>' + s + '<c:firstSliceAng val="0"/><c:holeSize val="55"/></c:doughnutChart>' : '<c:pieChart><c:varyColors val="1"/>' + s + '<c:firstSliceAng val="0"/></c:pieChart>';
    return envoltorio(o.titulo, plot, 'r');
  }

  function libro(hojas, graficos, nombreArchivo){ // graficos: [{xml, from:[c,r], to:[c,r]}] en la hoja 0
    const files = [];
    const n = hojas.length;
    files.push(['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      hojas.map((h, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('') +
      (graficos.length ? '<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>' + graficos.map((g, i) => '<Override PartName="/xl/charts/chart' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>').join('') : '') +
      '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>']);
    files.push(['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>']);
    const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    files.push(['docProps/core.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>' + xe(nombreArchivo) + '</dc:title><dc:creator>Mis Gastos</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">' + now + '</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">' + now + '</dcterms:modified></cp:coreProperties>']);
    files.push(['docProps/app.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Mis Gastos</Application></Properties>']);
    const filtros = hojas.map((h, i) => h.filtro ? '<definedName name="_xlnm._FilterDatabase" localSheetId="' + i + '" hidden="1">' + xe(q(h.nombre) + '!' + h.filtro.split(':').map(x => x.replace(/([A-Z]+)(\d+)/, '$$$1$$$2')).join(':')) + '</definedName>' : '').join('');
    files.push(['xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView activeTab="0"/></bookViews><sheets>' +
      hojas.map((h, i) => '<sheet name="' + xe(h.nombre) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('') + '</sheets>' + (filtros ? '<definedNames>' + filtros + '</definedNames>' : '') + '<calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>']);
    files.push(['xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      hojas.map((h, i) => '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('') +
      '<Relationship Id="rId' + (n + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>']);
    files.push(['xl/styles.xml', STYLES]);
    hojas.forEach((h, i) => files.push(['xl/worksheets/sheet' + (i + 1) + '.xml', sheetXml(h, i === 0)]));
    if(graficos.length){
      files.push(['xl/worksheets/_rels/sheet1.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>']);
      files.push(['xl/drawings/drawing1.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" ' + A + '>' +
        graficos.map((g, i) => '<xdr:twoCellAnchor editAs="oneCell"><xdr:from><xdr:col>' + g.from[0] + '</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>' + g.from[1] + '</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to><xdr:col>' + g.to[0] + '</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>' + g.to[1] + '</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>' +
          '<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="' + (i + 2) + '" name="Gráfico ' + (i + 1) + '"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId' + (i + 1) + '"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>').join('') + '</xdr:wsDr>']);
      files.push(['xl/drawings/_rels/drawing1.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        graficos.map((g, i) => '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart' + (i + 1) + '.xml"/>').join('') + '</Relationships>']);
      graficos.forEach((g, i) => files.push(['xl/charts/chart' + (i + 1) + '.xml', g.xml]));
    }
    return zip(files);
  }
  return {S, hoja, libro, barras, lineas, tarta, ref, aref, q, serial, colL, r2};
})();

const PALETA = ['2F527F','E0B54F','7FA3CF','C9825A','6FA68B','9AA9BF','B98BB0','D6A77A','4E6A8F','A7BD6B','8C6F5A','5FA7A6'];

function buildXlsx(rango, y, m){
  const items = currentItems();
  refreshCats();
  const X = XL, S = X.S, q = X.q, R = X.r2;
  const todos = Object.values(items).filter(isMov);
  let pref = '', nombre = '', periodo = '';
  if(rango === 'mes'){ pref = ymOf(y, m); nombre = pref; periodo = cap(monthYear(y, m)) + (isComplete(y, m) ? '' : ' (hasta el ' + today.getDate() + ' de ' + monthLong(y, m) + ')'); }
  else if(rango === 'ano'){ pref = String(y); nombre = String(y); periodo = 'Año ' + y + (y < TY ? '' : ' (hasta el ' + today.toLocaleDateString('es-ES') + ')'); }
  else { nombre = 'todo'; }
  const movs = todos.filter(v => v.fecha.startsWith(pref)).sort((a, b) => a.fecha.localeCompare(b.fecha) || (a.creado||0) - (b.creado||0));
  if(!movs.length) return null;
  if(rango === 'todo') periodo = 'Todo el historial (' + movs[0].fecha.split('-').reverse().join('/') + ' – ' + movs[movs.length - 1].fecha.split('-').reverse().join('/') + ')';

  // Meses del periodo
  const meses = [];
  if(rango === 'mes') meses.push([y, m]);
  else {
    let [fy, fm] = rango === 'ano' ? [y, 0] : ymParts(movs[0].fecha.slice(0, 7));
    const lastY = rango === 'ano' ? y : TY, lastM = rango === 'ano' ? (y < TY ? 11 : TM) : TM;
    while(fy < lastY || (fy === lastY && fm <= lastM)){ meses.push([fy, fm]); fm++; if(fm > 11){ fm = 0; fy++; } }
    if(rango === 'ano') while(meses.length > 1 && !movs.some(v => v.fecha.startsWith(ymOf(...meses[0])))) meses.shift();
  }
  const nMeses = meses.length;
  const anos = rango === 'mes' ? 1 / 12 : rango === 'ano' ? 1 : new Set(meses.map(x => x[0])).size;
  const bMes = budgetVal(), bAno = budgetYear();
  const limiteTotal = rango === 'mes' ? (bMes || (bAno ? bAno / 12 : 0)) : rango === 'ano' ? (bAno || bMes * nMeses) : (bMes ? bMes * nMeses : bAno * anos);

  /* --- Movimientos --- */
  const hM = X.hoja('Movimientos');
  hM.cols = [12, 10, 20, 32, 16, 13, 7, 10]; hM.freeze = 1;
  hM.row(0, 0, ['Fecha','Tipo','Categoría','Concepto','Forma de pago','Importe (€)','Fijo','Mes'].map(v => ({v, s: S.head})));
  movs.forEach((v, i) => hM.row(i + 1, 0, [{v: X.serial(v.fecha), s: S.date}, TIPO_TXT[tipoDe(v)], v.k === 'retirada' ? '' : catName(v.cat, v.k), v.nota || '', v.k === 'retirada' ? '' : (PAGO_NAME[v.pago] || 'Sin indicar'), {v: R(amt(v)), s: S.eur}, v.fijo ? 'Sí' : 'No', v.fecha.slice(0, 7)]));
  const nM = Math.max(movs.length + 1, 2);
  hM.filtro = 'A1:H' + nM;
  const MV = col => q('Movimientos') + '!$' + col + '$2:$' + col + '$' + nM;
  const sumif = (crit) => 'SUMIFS(' + MV('F') + ',' + crit.map(([c, v]) => MV(c) + ',' + v).join(',') + ')';
  const sumMov = pred => R(movs.filter(pred).reduce((a, v) => a + amt(v), 0));
  const txtF = s => '"' + String(s).replace(/"/g, '""') + '"';

  /* --- Evolución (días si es un mes; meses si es un año o todo) --- */
  const hE = X.hoja(rango === 'mes' ? 'Días' : 'Meses');
  hE.freeze = 1;
  let evo;
  if(rango === 'mes'){
    const dim = new Date(y, m + 1, 0).getDate(), hasta = isComplete(y, m) ? dim : today.getDate();
    hE.cols = [8, 12, 13, 13, 16, 16];
    hE.row(0, 0, ['Día','Fecha','Ingresos (€)','Gastos (€)','Gasto acumulado (€)','Presupuesto del mes (€)'].map(v => ({v, s: S.head})));
    let acc = 0; const dias = [], gas = [], accs = [];
    for(let d = 1; d <= hasta; d++){
      const f = ymOf(y, m) + '-' + pad(d), r = d, rr = r + 1;
      const ing = sumMov(v => v.k === 'ingreso' && v.fecha === f), g = sumMov(v => isGasto(v) && v.fecha === f);
      acc = R(acc + g);
      const lab = pad(d) + '/' + pad(m + 1);
      hE.row(r, 0, [lab, {v: X.serial(f), s: S.date},
        {f: sumif([['B', '"Ingreso"'], ['A', 'B' + rr]]), v: ing, s: S.eur},
        {f: sumif([['B', '"Gasto"'], ['A', 'B' + rr]]), v: g, s: S.eur},
        {f: 'SUM($D$2:D' + rr + ')', v: acc, s: S.eur},
        bMes ? {v: bMes, s: S.eur} : '']);
      dias.push(lab); gas.push(g); accs.push(acc);
    }
    const last = hasta + 1, D = q('Días');
    const cat = {ref: D + '!$A$2:$A$' + last, vals: dias};
    evo = {cat,
      g1: X.barras({titulo: 'Gastos por día', cat, gap: 40,
        series: [{name: 'Gastos (€)', nameRef: D + '!$D$1', ref: D + '!$D$2:$D$' + last, vals: gas, color: '2F527F'}]}),
      g2: X.lineas({titulo: bMes ? 'Gasto acumulado frente al presupuesto' : 'Gasto acumulado del mes', cat,
        series: [{name: 'Gasto acumulado (€)', nameRef: D + '!$E$1', ref: D + '!$E$2:$E$' + last, vals: accs, color: '2F527F'}]
          .concat(bMes ? [{name: 'Presupuesto del mes (€)', nameRef: D + '!$F$1', ref: D + '!$F$2:$F$' + last, vals: dias.map(() => bMes), color: 'C9825A', dash: true}] : [])})};
  } else {
    hE.cols = [10, 13, 13, 13, 10, 15, 15, 14, 12];
    hE.row(0, 0, ['Mes','Ingresos (€)','Gastos (€)','Ahorro (€)','Tasa de ahorro','Presupuesto mensual (€)','Diferencia con presupuesto (€)','Gastos fijos (€)','Movimientos'].map(v => ({v, s: S.head})));
    const labs = [], ings = [], gass = [], ahos = [];
    meses.forEach(([yy, mm], i) => {
      const r = i + 1, key = ymOf(yy, mm), rr = r + 1;
      const ing = sumMov(v => v.k === 'ingreso' && v.fecha.startsWith(key)), g = sumMov(v => isGasto(v) && v.fecha.startsWith(key));
      const fij = sumMov(v => isGasto(v) && v.fijo && v.fecha.startsWith(key)), cnt = movs.filter(v => v.fecha.startsWith(key)).length;
      hE.row(r, 0, [key,
        {f: sumif([['B', '"Ingreso"'], ['H', 'A' + rr]]), v: ing, s: S.eur},
        {f: sumif([['B', '"Gasto"'], ['H', 'A' + rr]]), v: g, s: S.eur},
        {f: 'B' + rr + '-C' + rr, v: R(ing - g), s: S.eur},
        {f: 'IF(B' + rr + '>0,D' + rr + '/B' + rr + ',"")', v: ing > 0 ? (ing - g) / ing : '', s: S.pct},
        bMes ? {v: bMes, s: S.eur} : '',
        {f: 'IF(F' + rr + '="","",F' + rr + '-C' + rr + ')', v: bMes ? R(bMes - g) : '', s: S.eur},
        {f: sumif([['B', '"Gasto"'], ['H', 'A' + rr], ['G', '"Sí"']]), v: fij, s: S.eur},
        {f: 'COUNTIFS(' + MV('H') + ',A' + rr + ')', v: cnt, s: S.int}]);
      labs.push(cap(new Date(yy, mm, 1).toLocaleDateString('es-ES', {month: 'short', year: '2-digit'}).replace('.', ''))); ings.push(ing); gass.push(g); ahos.push(R(ing - g));
    });
    const tr = nMeses + 1, last = nMeses + 1;
    const ti = R(ings.reduce((a, b) => a + b, 0)), tg = R(gass.reduce((a, b) => a + b, 0));
    hE.row(tr, 0, [{v: 'Total', s: S.tLab}, {f: 'SUM(B2:B' + last + ')', v: ti, s: S.tEur}, {f: 'SUM(C2:C' + last + ')', v: tg, s: S.tEur}, {f: 'SUM(D2:D' + last + ')', v: R(ti - tg), s: S.tEur},
      {f: 'IF(B' + (tr + 1) + '>0,D' + (tr + 1) + '/B' + (tr + 1) + ',"")', v: ti > 0 ? (ti - tg) / ti : '', s: S.tPct}, bMes ? {f: 'SUM(F2:F' + last + ')', v: R(bMes * nMeses), s: S.tEur} : {v: '', s: S.tLab},
      bMes ? {f: 'SUM(G2:G' + last + ')', v: R(bMes * nMeses - tg), s: S.tEur} : {v: '', s: S.tLab}, {f: 'SUM(H2:H' + last + ')', v: sumMov(v => isGasto(v) && v.fijo), s: S.tEur}, {f: 'SUM(I2:I' + last + ')', v: movs.length, s: S.tLab}]);
    const cat = {ref: q('Meses') + '!$A$2:$A$' + last, vals: meses.map(([yy, mm]) => ymOf(yy, mm))};
    evo = {cat,
      g1: X.barras({titulo: 'Ingresos y gastos por mes', cat, series: [
        {name: 'Ingresos (€)', nameRef: q('Meses') + '!$B$1', ref: q('Meses') + '!$B$2:$B$' + last, vals: ings, color: '6FA68B'},
        {name: 'Gastos (€)', nameRef: q('Meses') + '!$C$1', ref: q('Meses') + '!$C$2:$C$' + last, vals: gass, color: '2F527F'}]}),
      g2: X.lineas({titulo: 'Ahorro de cada mes', cat, series: [{name: 'Ahorro (€)', nameRef: q('Meses') + '!$D$1', ref: q('Meses') + '!$D$2:$D$' + last, vals: ahos, color: 'C99A2E'}]})};
  }

  /* --- Categorías --- */
  const hC = X.hoja('Categorías');
  hC.cols = [22, 13, 10, 14, 14, 9, 16, 10, 16, 3, 22, 10]; hC.freeze = 1;
  hC.row(0, 0, ['Categoría','Gastado (€)','% del total','Media mensual (€)','Presupuesto (€)','Periodo','Límite en el periodo (€)','Usado','Estado'].map(v => ({v, s: S.head})));
  hC.row(0, 10, [{v: 'Meses del periodo', s: S.kLab}, {v: nMeses, s: S.int}]);
  hC.row(1, 10, [{v: 'Años equivalentes', s: S.kLab}, {v: R(anos * 1000) / 1000}]);
  hC.row(2, 10, [{v: 'Un presupuesto mensual se multiplica por los meses del periodo; uno anual, por los años equivalentes (1/12 si exportas un mes).', s: S.note}]);
  const gastoCat = {}; movs.filter(v => isGasto(v)).forEach(v => gastoCat[v.cat] = (gastoCat[v.cat] || 0) + amt(v));
  const totalG = R(Object.values(gastoCat).reduce((a, b) => a + b, 0));
  const catRows = CAT.filter(c => gastoCat[c.id] || (c.presu && !c.oculta)).map(c => ({c, g: R(gastoCat[c.id] || 0)}))
    .sort((a, b) => b.g - a.g || a.c.nombre.localeCompare(b.c.nombre));
  const filaCat = {};
  catRows.forEach(({c, g}, i) => {
    const r = i + 1, rr = r + 1; filaCat[c.id] = rr;
    const lim = c.presu ? R(c.periodo === 'ano' ? c.presu * anos : c.presu * nMeses) : '';
    const uso = lim ? g / lim : '';
    hC.row(r, 0, [c.nombre,
      {f: sumif([['B', '"Gasto"'], ['C', 'A' + rr]]), v: g, s: S.eur},
      {f: 'IF($B$' + (catRows.length + 2) + '>0,B' + rr + '/$B$' + (catRows.length + 2) + ',0)', v: totalG ? g / totalG : 0, s: S.pct},
      {f: 'B' + rr + '/$L$1', v: R(g / nMeses), s: S.eur},
      c.presu ? {v: c.presu, s: S.eur} : '',
      c.presu ? (c.periodo === 'ano' ? 'Año' : 'Mes') : '',
      {f: 'IF(E' + rr + '="","",IF(F' + rr + '="Año",E' + rr + '*$L$2,E' + rr + '*$L$1))', v: lim, s: S.eur},
      {f: 'IF(G' + rr + '="","",B' + rr + '/G' + rr + ')', v: uso, s: S.pct},
      {f: 'IF(G' + rr + '="","Sin presupuesto",IF(H' + rr + '>1,"Superado",IF(H' + rr + '>0.85,"Cerca del límite","Dentro")))', v: !lim ? 'Sin presupuesto' : uso > 1 ? 'Superado' : uso > .85 ? 'Cerca del límite' : 'Dentro'}]);
  });
  const ctr = catRows.length + 1;
  hC.row(ctr, 0, [{v: 'Total', s: S.tLab}, {f: 'SUM(B2:B' + ctr + ')', v: totalG, s: S.tEur}, {f: 'IF(B' + (ctr + 1) + '>0,1,0)', v: totalG ? 1 : 0, s: S.tPct}, {f: 'B' + (ctr + 1) + '/$L$1', v: R(totalG / nMeses), s: S.tEur}]);
  const conGasto = catRows.filter(x => x.g > 0);
  const g3 = conGasto.length ? X.tarta({titulo: 'En qué se va el dinero', donut: true, colores: PALETA,
    cat: {ref: q('Categorías') + '!$A$2:$A$' + (conGasto.length + 1), vals: conGasto.map(x => x.c.nombre)},
    serie: {name: 'Gastado (€)', nameRef: q('Categorías') + '!$B$1', ref: q('Categorías') + '!$B$2:$B$' + (conGasto.length + 1), vals: conGasto.map(x => x.g)}}) : null;

  /* --- Presupuestos --- */
  const hP = X.hoja('Presupuestos');
  hP.cols = [24, 14, 16, 10, 16];
  hP.row(0, 0, ['Presupuesto','Gastado (€)','Límite en el periodo (€)','Usado','Estado'].map(v => ({v, s: S.head})));
  const pres = [];
  if(limiteTotal) pres.push({nombre: 'Total', gF: q('Categorías') + '!B' + (ctr + 1), g: totalG, lim: R(limiteTotal), limF: null});
  catRows.filter(x => x.c.presu).forEach(({c, g}) => pres.push({nombre: c.nombre + (c.periodo === 'ano' ? ' (anual)' : ''), gF: q('Categorías') + '!B' + filaCat[c.id], g, limF: q('Categorías') + '!G' + filaCat[c.id], lim: R(c.periodo === 'ano' ? c.presu * anos : c.presu * nMeses)}));
  pres.forEach((p, i) => {
    const rr = i + 2, uso = p.lim ? p.g / p.lim : '';
    hP.row(i + 1, 0, [i === 0 && p.nombre === 'Total' ? {v: 'Total', s: S.bold} : p.nombre, {f: p.gF, v: p.g, s: S.eur}, p.limF ? {f: p.limF, v: p.lim, s: S.eur} : {v: p.lim, s: S.eur},
      {f: 'IF(C' + rr + '>0,B' + rr + '/C' + rr + ',"")', v: uso, s: S.pct},
      {f: 'IF(C' + rr + '="","",IF(D' + rr + '>1,"Superado",IF(D' + rr + '>0.85,"Cerca del límite","Dentro")))', v: uso > 1 ? 'Superado' : uso > .85 ? 'Cerca del límite' : 'Dentro'}]);
  });
  if(!pres.length) hP.row(1, 0, [{v: 'No tienes presupuestos. Ponlos en la app, en Ajustes › Categorías y presupuestos.', s: S.note}]);
  else hP.row(pres.length + 2, 0, [{v: limiteTotal && rango !== 'mes' && !bAno ? 'El límite total es el presupuesto mensual por los meses del periodo.' : 'Los presupuestos anuales se prorratean si exportas un solo mes.', s: S.note}]);
  const g4 = pres.length ? X.barras({titulo: 'Presupuesto y gastado', horiz: true, labels: false, gap: 50, overlap: 0,
    cat: {ref: q('Presupuestos') + '!$A$2:$A$' + (pres.length + 1), vals: pres.map(p => p.nombre)},
    series: [{name: 'Gastado (€)', nameRef: q('Presupuestos') + '!$B$1', ref: q('Presupuestos') + '!$B$2:$B$' + (pres.length + 1), vals: pres.map(p => p.g), color: '2F527F'},
      {name: 'Límite en el periodo (€)', nameRef: q('Presupuestos') + '!$C$1', ref: q('Presupuestos') + '!$C$2:$C$' + (pres.length + 1), vals: pres.map(p => p.lim), color: 'E0B54F'}]}) : null;

  /* --- Desglose: formas de pago e ingresos --- */
  const hD = X.hoja('Desglose');
  hD.cols = [18, 14, 10, 3, 20, 14, 10];
  hD.row(0, 0, ['Forma de pago','Gastado (€)','%'].map(v => ({v, s: S.head})));
  hD.row(0, 4, ['Origen del ingreso','Importe (€)','%'].map(v => ({v, s: S.head})));
  const pagos = {}; movs.filter(v => isGasto(v)).forEach(v => { const n = PAGO_NAME[v.pago] || 'Sin indicar'; pagos[n] = (pagos[n] || 0) + amt(v); });
  const pagoRows = Object.entries(pagos).map(([n, g]) => [n, R(g)]).sort((a, b) => b[1] - a[1]);
  pagoRows.forEach(([n, g], i) => { const rr = i + 2;
    hD.row(i + 1, 0, [n, {f: sumif([['B', '"Gasto"'], ['E', 'A' + rr]]), v: g, s: S.eur}, {f: 'IF($B$' + (pagoRows.length + 2) + '>0,B' + rr + '/$B$' + (pagoRows.length + 2) + ',0)', v: totalG ? g / totalG : 0, s: S.pct}]); });
  if(pagoRows.length) hD.row(pagoRows.length + 1, 0, [{v: 'Total', s: S.tLab}, {f: 'SUM(B2:B' + (pagoRows.length + 1) + ')', v: totalG, s: S.tEur}, {f: 'IF(B' + (pagoRows.length + 2) + '>0,1,0)', v: totalG ? 1 : 0, s: S.tPct}]);
  const ingC = {}; movs.filter(v => v.k === 'ingreso').forEach(v => { const n = catName(v.cat, 'ingreso'); ingC[n] = (ingC[n] || 0) + amt(v); });
  const ingRows = Object.entries(ingC).map(([n, g]) => [n, R(g)]).sort((a, b) => b[1] - a[1]);
  const totalI = R(ingRows.reduce((a, b) => a + b[1], 0));
  ingRows.forEach(([n, g], i) => { const rr = i + 2;
    hD.row(i + 1, 4, [n, {f: sumif([['B', '"Ingreso"'], ['C', 'E' + rr]]), v: g, s: S.eur}, {f: 'IF($F$' + (ingRows.length + 2) + '>0,F' + rr + '/$F$' + (ingRows.length + 2) + ',0)', v: totalI ? g / totalI : 0, s: S.pct}]); });
  if(ingRows.length) hD.row(ingRows.length + 1, 4, [{v: 'Total', s: S.tLab}, {f: 'SUM(F2:F' + (ingRows.length + 1) + ')', v: totalI, s: S.tEur}, {f: 'IF(F' + (ingRows.length + 2) + '>0,1,0)', v: totalI ? 1 : 0, s: S.tPct}]);
  else hD.row(1, 4, [{v: 'Sin ingresos en el periodo', s: S.note}]);
  const g5 = pagoRows.length ? X.tarta({titulo: 'Cómo pagaste', colores: ['2F527F','E0B54F','6FA68B','C9825A','7FA3CF','9AA9BF'],
    cat: {ref: q('Desglose') + '!$A$2:$A$' + (pagoRows.length + 1), vals: pagoRows.map(x => x[0])},
    serie: {name: 'Gastado (€)', nameRef: q('Desglose') + '!$B$1', ref: q('Desglose') + '!$B$2:$B$' + (pagoRows.length + 1), vals: pagoRows.map(x => x[1])}}) : null;

  /* --- Resumen --- */
  const hR = X.hoja('Resumen');
  hR.grid = false; hR.cols = [17, 17, 17, 17, 17, 17]; hR.alto = {0: 30, 4: 26};
  const ingT = sumMov(v => v.k === 'ingreso'), gasT = totalG;
  hR.row(0, 0, [{v: 'Mis Gastos', s: S.title}]);
  hR.row(1, 0, [{v: periodo, s: S.bold}]);
  hR.row(2, 0, [{v: 'Exportado el ' + today.toLocaleDateString('es-ES') + '. Los datos de detalle están en las otras hojas; si cambias un importe en Movimientos, todo se recalcula.', s: S.note}]);
  hR.row(3, 0, ['Ingresos','Gastos','Ahorro','Tasa de ahorro','Presupuesto','Usado del presupuesto'].map(v => ({v, s: S.kLab})));
  hR.row(4, 0, [
    {f: sumif([['B', '"Ingreso"']]), v: ingT, s: S.kEur},
    {f: sumif([['B', '"Gasto"']]), v: gasT, s: S.kEur},
    {f: 'A5-B5', v: R(ingT - gasT), s: S.kEur},
    {f: 'IF(A5>0,C5/A5,"")', v: ingT > 0 ? (ingT - gasT) / ingT : '', s: S.kPct},
    limiteTotal ? {f: q('Presupuestos') + '!C2', v: R(limiteTotal), s: S.kEur} : {v: 'Sin presupuesto', s: S.kLab},
    limiteTotal ? {f: 'IF(E5>0,B5/E5,"")', v: gasT / limiteTotal, s: S.kPct} : {v: '', s: S.kLab}]);
  hR.row(5, 0, [{v: 'Movimientos', s: S.kLab}, {v: 'Media de gasto al mes', s: S.kLab}, {v: rango === 'mes' ? 'Media de gasto al día' : 'Meses', s: S.kLab}]);
  const diasPer = rango === 'mes' ? (isComplete(y, m) ? new Date(y, m + 1, 0).getDate() : today.getDate()) : 0;
  hR.row(6, 0, [{f: 'COUNTA(' + MV('A') + ')', v: movs.length, s: S.kInt}, {f: 'B5/' + nMeses, v: R(gasT / nMeses), s: S.kEur},
    rango === 'mes' ? {f: 'B5/' + diasPer, v: R(gasT / diasPer), s: S.kEur} : {v: nMeses, s: S.kInt}]);
  hR.row(8, 0, [{v: 'Gráficos', s: S.sec}]);
  [1, 2, 3, 4, 5].forEach(c => hR.set(c, 8, {v: '', s: S.sec}));

  const graficos = [];
  let fila = 10;
  const poner = (xml, alto) => { if(!xml) return; graficos.push({xml, from: [0, fila], to: [6, fila + alto]}); fila += alto + 1; };
  poner(evo.g1, 18); poner(evo.g2, 17); poner(g3, 19); poner(g4, Math.max(12, 5 + pres.length * 2)); poner(g5, 17);
  hR.drawing = graficos.length > 0;

  const bytes = X.libro([hR, hM, hE, hC, hP, hD], graficos, 'Mis Gastos ' + nombre);
  return {name: 'mis-gastos-' + nombre + '.xlsx', bytes};
}

function exportarExcel(rango, y, m){
  if(isDemo){ toast('Apunta tu primer movimiento para poder exportar.'); return; }
  let r;
  try{ r = buildXlsx(rango, Number(y), Number(m)); }
  catch(e){ console.error(e); toast('No se pudo crear el Excel. Prueba con CSV.'); return; }
  if(!r){ toast('No hay datos en ese periodo.'); return; }
  const url = URL.createObjectURL(new Blob([r.bytes], {type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));
  const a = Object.assign(document.createElement('a'), {href: url, download: r.name});
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  toast('Descargado: ' + r.name);
}

/* ---------- Conexión con GitHub ---------- */
const dlgAj = $('ajustes');
function pintarAjustes(){
  const S = store.S, c = S.cfg;
  const est = $('ajEstado');
  est.dataset.s = S.error ? 'err' : c ? 'ok' : '';
  est.textContent = S.error ? S.error : c ? 'Conectado a ' + c.owner + '/' + c.repo + '.' : 'Sin conectar: tus gastos solo están en este dispositivo.';
  $('ajDesconectar').disabled = !c; $('ajSync').disabled = !c;
  $('ajConectar').textContent = c ? 'Guardar y reconectar' : 'Conectar';
}
$('sync').addEventListener('click', () => {
  const c = store.S.cfg;
  $('ajOwner').value = c ? c.owner : ''; $('ajRepo').value = c ? c.repo : 'mis-gastos-datos';
  $('ajToken').value = c ? c.token : ''; $('ajNombre').value = c ? (c.nombre || '') : '';
  pintarAjustes();
  dlgAj.showModal();
});
$('ajCerrar').addEventListener('click', () => dlgAj.close());
dlgAj.addEventListener('click', e => { if(e.target === dlgAj) dlgAj.close(); });
$('ajConectar').addEventListener('click', async () => {
  const nuevo = {owner: $('ajOwner').value.trim().replace(/^@/, ''), repo: $('ajRepo').value.trim(), token: $('ajToken').value.trim(), nombre: $('ajNombre').value.trim()};
  const est = $('ajEstado');
  if(!nuevo.owner || !nuevo.repo || !nuevo.token){ est.dataset.s = 'err'; est.textContent = 'Rellena tu usuario, el repositorio y el token.'; return; }
  est.dataset.s = ''; est.textContent = 'Comprobando…';
  $('ajConectar').disabled = true;
  try{
    await store.conectar(nuevo);
    pintarAjustes(); toast('Conectado con GitHub');
    setTimeout(() => dlgAj.close(), 700);
  }catch(e){ est.dataset.s = 'err'; est.textContent = (e && e.message) || 'No se pudo conectar. Revisa tu conexión.'; }
  $('ajConectar').disabled = false;
});
$('ajSync').addEventListener('click', async () => { $('ajEstado').textContent = 'Sincronizando…'; await store.sincronizar(); pintarAjustes(); });
$('ajDesconectar').addEventListener('click', () => {
  const b = $('ajDesconectar');
  if(!b.dataset.confirm){
    b.dataset.confirm = '1'; b.textContent = 'Pulsa otra vez para desconectar';
    setTimeout(() => { delete b.dataset.confirm; b.textContent = 'Desconectar'; }, 4000);
    return;
  }
  delete b.dataset.confirm; b.textContent = 'Desconectar';
  store.desconectar(); pintarAjustes(); toast('Desconectado. Tus gastos siguen en GitHub y aquí queda una copia.');
});

/* ---------- Importar CSV ---------- */
function leerCsv(texto){
  texto = texto.replace(/^﻿/, '');
  const primera = texto.split(/\r?\n/, 1)[0] || '';
  const sep = (primera.match(/;/g) || []).length >= (primera.match(/,/g) || []).length ? ';' : ',';
  const filas = []; let fila = [], campo = '', comillas = false;
  for(let i = 0; i < texto.length; i++){
    const ch = texto[i];
    if(comillas){
      if(ch === '"'){ if(texto[i+1] === '"'){ campo += '"'; i++; } else comillas = false; }
      else campo += ch;
    } else if(ch === '"') comillas = true;
    else if(ch === sep){ fila.push(campo); campo = ''; }
    else if(ch === '\n' || ch === '\r'){ if(ch === '\r' && texto[i+1] === '\n') i++; fila.push(campo); filas.push(fila); fila = []; campo = ''; }
    else campo += ch;
  }
  if(campo !== '' || fila.length){ fila.push(campo); filas.push(fila); }
  return filas.filter(f => f.some(c => c.trim() !== ''));
}
function fechaIso(t){
  t = String(t || '').trim();
  let m = t.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
  if(m) return m[3] + '-' + pad(+m[2]) + '-' + pad(+m[1]);
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? m[1] + '-' + m[2] + '-' + m[3] : null;
}
async function importar(file){
  let texto;
  try{ texto = await file.text(); }catch(e){ toast('No se pudo leer el archivo.'); return; }
  const filas = leerCsv(texto);
  if(filas.length < 2){ toast('El archivo está vacío.'); return; }
  const cab = filas[0].map(norm);
  const col = n => cab.findIndex(h => h.startsWith(n));
  const iF = col('fecha'), iT = col('tipo'), iC = col('categoria'), iN = col('concepto') >= 0 ? col('concepto') : col('nota'), iP = col('forma de pago'), iI = col('importe');
  if(iF < 0 || iI < 0){ toast('No reconozco el archivo: necesita columnas Fecha e Importe. Usa el CSV de movimientos.'); return; }
  refreshCats();
  const porNombre = {}; CAT.forEach(c => { porNombre[norm(c.nombre)] = c.id; porNombre[c.id] = c.id; });
  const ingPorNombre = {}; ING_CATS.forEach(([k, n]) => { ingPorNombre[norm(n)] = k; ingPorNombre[k] = k; });
  const pagoPorNombre = {}; PAGOS.forEach(([k, n]) => { pagoPorNombre[norm(n)] = k; pagoPorNombre[k] = k; });
  const clave = v => tipoDe(v)[0] + '|' + v.fecha + '|' + v.cat + '|' + Number(v.importe).toFixed(2) + '|' + norm(v.nota);
  const existentes = {};
  Object.values(store.S.items).forEach(v => { if(isMov(v)){ const k = clave(v); existentes[k] = (existentes[k] || 0) + 1; } });
  const nuevos = [], catsNuevas = []; let repetidos = 0, malos = 0;
  let orden = Math.max(...CAT.map(c => c.orden)) + 1;
  // Extractos del banco sin columna Tipo: los importes negativos son gastos y los positivos, ingresos
  const conSigno = iT < 0 && filas.slice(1).some(f => parseAmount(f[iI]) < 0);
  filas.slice(1).forEach((f, i) => {
    const fecha = fechaIso(f[iF]); let importe = parseAmount(f[iI]);
    const tipoTxt = norm(iT >= 0 ? f[iT] : '');
    let k = tipoTxt.startsWith('ingreso') ? 'ingreso' : tipoTxt.startsWith('retirada') ? 'retirada' : 'gasto';
    if(conSigno){ k = importe > 0 ? 'ingreso' : 'gasto'; }
    if(importe < 0) importe = -importe;
    if(!fecha || !(importe > 0)){ malos++; return; }
    const nombreCat = String(iC >= 0 ? f[iC] : '').trim();
    let cat;
    if(k === 'retirada') cat = '';
    else if(k === 'ingreso') cat = ingPorNombre[norm(nombreCat)] || 'otros_ing';
    else {
      cat = porNombre[norm(nombreCat)];
      if(!cat && nombreCat){ // categoría que no existe: se crea
        cat = 'c' + store.newId().replace(/-/g, '').slice(0, 8);
        porNombre[norm(nombreCat)] = cat;
        catsNuevas.push({id: 'cat-' + cat, k: 'cat', cat, nombre: nombreCat.slice(0, 30), orden: orden++, presu: 0, periodo: 'mes'});
      }
      cat = cat || 'otros';
    }
    const v = {k, fecha, cat, importe, nota: iN >= 0 ? String(f[iN] || '').trim().slice(0, 80) : '', pago: iP >= 0 && k !== 'retirada' ? (pagoPorNombre[norm(f[iP])] || '') : '', creado: Date.now() + i};
    const kk = clave(v);
    if(existentes[kk] > 0){ existentes[kk]--; repetidos++; return; }
    v.id = store.newId(); nuevos.push(v);
  });
  if(nuevos.length || catsNuevas.length) store.putMany(catsNuevas.concat(nuevos));
  const partes = [nuevos.length === 1 ? '1 movimiento importado' : nuevos.length + ' movimientos importados'];
  if(repetidos) partes.push(repetidos + ' ya estaban');
  if(catsNuevas.length) partes.push(catsNuevas.length === 1 ? '1 categoría nueva' : catsNuevas.length + ' categorías nuevas');
  if(malos) partes.push(malos + ' filas sin fecha o importe válidos');
  toast(partes.join(' · '));
}
$('impBtn').addEventListener('click', () => $('impFile').click());
$('impFile').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if(f) importar(f); });

if('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
store.start();
