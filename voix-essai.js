/* Kōdo : la voix naturelle de l'assistant. Tout est calculé sur l'appareil, dans ce fil à part : aucun texte n'est envoyé.
   Modèle : Pocket TTS de Kyutai (CC BY 4.0), version ONNX de Vincweb. Voix : Estelle (CC0). Moteur : ONNX Runtime Web (MIT). */
const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';
/* version figée + empreinte de chaque fichier : si un octet change, on refuse. Le second dépôt est une copie de secours, à l'identique */
const SRC = ['https://huggingface.co/Vincweb/pocket-tts-french-onnx/resolve/84541283b060685dbc7f9f9d8066f4b00235820c/', 'https://huggingface.co/6l3m/kairos-voice/resolve/06c4948ea89c600d9e0b0870e5ecc636aa09cec8/fr/'];
const FILES = {
  main: ['flow_lm_main_int8.onnx', 76063417, 'fbdafb5f3f004565114aca628ebf96c4c5c6e861d953f293351c2c585fbc211f'],
  flow: ['flow_lm_flow_int8.onnx', 9966003, 'edee960ed0d3783bc31c9d3ae182884562193d78bbc3ab28fefa23bd2949e0e4'],
  mimi: ['mimi_decoder_int8.onnx', 22688110, 'b7fd081d6ee991521553a32ffc19981bc40a68042c3219cd1b6845c983c84e21'],
  emb: ['text_embeddings.f16', 8194048, '00cbfe5ea0e0a93689e07917750cc99193af02800e35190333dbbcef50a6d2af'],
  voix: ['voices/estelle.f16', 3784704, '24b8fed0f9b0b959960c05008b77c1df7d436bd269121dc235b1cc8bd48b26f1'],
  tok: ['tokenizer.json', 246403, null],
  conf: ['manifest.json', 5318, null]
};
const TOTAL = Object.values(FILES).reduce((t, f) => t + f[1], 0), CACHE = 'kodo-voix-1';
let ort, M, main, flow, mimi, emb, voix, tok, pret = null, tour = 0, file = Promise.resolve();
/* secondes de calcul pour une seconde de son : mesuré en route, décide de l'avance à prendre avant de parler */
let vit = .6;
let PAS = 4, DEC = 1, TMP = .3, graine = 1; const rnd = () => { graine = graine + 0x6D2B79F5 | 0; let t = Math.imul(graine ^ graine >>> 15, 1 | graine); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };

const post = (m, t) => self.postMessage(m, t || []);
/* laisse passer les messages (« stop ») entre deux images de son */
const souffle = (() => { const c = new MessageChannel(), q = []; c.port1.onmessage = () => q.shift()(); return () => new Promise(r => { q.push(r); c.port2.postMessage(0); }); })();

/* ---- fichiers : du cache, sinon téléchargés une fois ---- */
async function boite() { try { return await caches.open(CACHE); } catch (_) { return null; } }
const cle = n => self.location.origin + '/voix/' + n;
async function lire(nom, prog, reseau) {
  const [chemin, taille, sha] = FILES[nom], c = await boite(), vu = c && await c.match(cle(chemin));
  if (vu) { const b = await vu.arrayBuffer(); if (b.byteLength === taille) { prog(taille); return b; } await c.delete(cle(chemin)); }
  if (!reseau) throw new Error('absent');
  let dernier;
  for (const base of SRC) {
    try {
      const r = await fetch(base + chemin); if (!r.ok || !r.body) throw new Error('réseau ' + r.status);
      const out = new Uint8Array(taille), lec = r.body.getReader(); let n = 0;
      for (;;) { const { done, value } = await lec.read(); if (done) break; if (n + value.length > taille) throw new Error('fichier inattendu'); out.set(value, n); n += value.length; prog(value.length); }
      if (n !== taille) { prog(-n); throw new Error('téléchargement coupé'); }
      if (sha) { const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', out))].map(x => x.toString(16).padStart(2, '0')).join(''); if (h !== sha) { prog(-n); throw new Error('fichier modifié'); } }
      if (c) try { await c.put(cle(chemin), new Response(out)); } catch (_) { /* plus de place : ça marche quand même, juste retéléchargé la prochaine fois */ }
      return out.buffer;
    } catch (e) { dernier = e; }
  }
  throw dernier;
}

/* ---- nombres sur 16 bits → 32 bits ---- */
let F16;
function f32(u16) {
  if (!F16) { F16 = new Float32Array(65536); for (let i = 0; i < 65536; i++) { const s = i >> 15 ? -1 : 1, e = (i >> 10) & 31, f = i & 1023; F16[i] = e === 0 ? s * f * 2 ** -24 : e === 31 ? (f ? NaN : s * Infinity) : s * (1 + f / 1024) * 2 ** (e - 15); } }
  const o = new Float32Array(u16.length); for (let i = 0; i < o.length; i++) o[i] = F16[u16[i]]; return o;
}

/* ---- découpage en jetons : Unigram, mot par mot ; ce qui est inconnu passe octet par octet ---- */
function lexique(j) {
  const V = j.model.vocab, id = new Map(), oct = [], vu = new Map(); let long = 1, min = 0;
  V.forEach(([p, s], i) => { min = Math.min(min, s); const m = /^<0x([0-9A-F]{2})>$/.exec(p); if (m) oct[parseInt(m[1], 16)] = i; else if (i >= (j.added_tokens || []).length) { id.set(p, i); long = Math.max(long, p.length); } });
  const mot = s => {
    if (vu.has(s)) return vu.get(s); const n = s.length, best = new Float64Array(n + 1), de = new Int32Array(n + 1).fill(-1); de[0] = 0;
    const va = (a, e, v) => { if (de[e] < 0 || v > best[e]) { best[e] = v; de[e] = a; } };
    for (let a = 0, k; a < n; a += k) { k = s.codePointAt(a) > 0xffff ? 2 : 1; for (let e = a + 1; e <= Math.min(n, a + long); e++) { const i = id.get(s.slice(a, e)); if (i !== undefined) va(a, e, best[a] + V[i][1]); } if (!id.has(s.slice(a, a + k))) va(a, a + k, best[a] + min - 10); }
    const out = []; for (let e = n; e > 0; e = de[e]) { const p = s.slice(de[e], e), i = id.get(p); out.unshift(...(i !== undefined ? [i] : [...new TextEncoder().encode(p)].map(o => oct[o] ?? 0))); }
    if (vu.size > 4000) vu.clear(); vu.set(s, out); return out;
  };
  return t => ('▁' + t.replace(/ /g, '▁')).split(/(?=▁)/).flatMap(mot);
}
/* mêmes préparations que le modèle d'origine */
function prepare(t) {
  for (const [a, b] of Object.entries(M.replace_characters || {})) t = t.split(a).join(b);
  t = t.replace(/;/g, ',').replace(/\s+/g, ' ').trim(); if (!t) return null;
  t = t[0].toUpperCase() + t.slice(1); if (/[\p{L}\p{N}]$/u.test(t)) t += '.'; else if (/,$/.test(t)) t = t.slice(0, -1) + '.';
  return { t, fin: (t.split(' ').length <= 4 ? 3 : 1) + 2 };
}
/* une phrase trop longue est coupée à une virgule, sinon à un espace */
function parts(t) {
  const max = M.max_tokens_per_chunk || 50; if (tok(t).length <= max) return [t];
  const out = []; let cur = '';
  for (const bout of t.split(/(?<=,)\s+/).flatMap(b => tok(b).length <= max ? [b] : b.split(/\s+/).reduce((l, m) => { const k = l.length - 1; if (k >= 0 && tok(l[k] + ' ' + m).length <= max) l[k] += ' ' + m; else l.push(m); return l; }, []))) {
    if (cur && tok(cur + ' ' + bout).length > max) { out.push(cur); cur = bout; } else cur = cur ? cur + ' ' + bout : bout;
  }
  if (cur) out.push(cur); return out;
}

/* ---- charger ---- */
function charger(reseau) {
  return pret || (pret = (async () => {
    let fait = 0, vu = -1; const prog = n => { fait += n; const p = Math.floor(fait / TOTAL * 100); if (p !== vu) { vu = p; post({ k: 'p', v: p }); } };
    const lib = import(ORT + 'ort.wasm.bundle.min.mjs').then(m => { ort = m.default && m.default.InferenceSession ? m.default : m; ort.env.wasm.wasmPaths = ORT; ort.env.wasm.numThreads = 1; ort.env.logLevel = 'error'; });
    const D = {}; for (const n of Object.keys(FILES)) D[n] = await lire(n, prog, reseau); // un par un : moins de mémoire d'un coup
    await lib; const txt = b => JSON.parse(new TextDecoder().decode(b)), o = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
    M = txt(D.conf); tok = lexique(txt(D.tok)); emb = new Uint16Array(D.emb);
    const V = f32(new Uint16Array(D.voix)), off = M.voices[M.default_voice].offsets; let p = 0;
    voix = M.flow_layers.map((l, i) => { const T = off[i], n = 2 * T * l.heads * l.head_dim, a = V.slice(p, p + n); p += n; return [a, [2, 1, T, l.heads, l.head_dim], T]; });
    main = await ort.InferenceSession.create(D.main, o); D.main = null; flow = await ort.InferenceSession.create(D.flow, o); D.flow = null; mimi = await ort.InferenceSession.create(D.mimi, o); D.mimi = null;
    // deux passages à vide : le premier chauffe le moteur, le second mesure la vitesse et vérifie que c'est bien du son
    await dire(-1, 'Oui.', tour, 3); const b = await dire(-1, 'Bonjour, tout est prêt.', tour); if (b && !(b.e > .002 && b.e < .7)) throw new Error('son illisible');
  })().catch(e => { pret = null; throw e; }));
}

/* ---- dire une phrase : des petits morceaux de son partent au fur et à mesure ---- */
const T = (a, d, t = 'float32') => new ort.Tensor(t, a, d);
const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
async function dire(id, texte, moi, limite) {
  const dim = M.conditioning_dim, L = M.latent_dim, ec = Math.sqrt(TMP), t0 = performance.now(); let nb = 0, en = 0;
  for (const morceau of parts(texte)) {
    const P = prepare(morceau); if (!P) continue; const ids = tok(P.t), E = new Float32Array(ids.length * dim);
    ids.forEach((k, i) => E.set(f32(emb.subarray(k * dim, (k + 1) * dim)), i * dim));
    const st = {}; voix.forEach(([a, d, t], i) => { st['cache_' + i] = T(a, d); st['offset_' + i] = T(BigInt64Array.of(BigInt(t)), [1], 'int64'); });
    const garde = (o, s) => { for (const k in o) if (k.startsWith('out_')) s[k.slice(4)] = o[k]; };
    const vide = T(new Float32Array(0), [1, 0, dim]), un = T(Float32Array.of(1), [1, 1]), zero = T(Float32Array.of(0), [1, 1]);
    garde(await main.run({ sequence: T(new Float32Array(0), [1, 0, L]), text_embeddings: T(E, [1, ids.length, dim]), ...st }), st);
    const sm = {}; M.mimi_states.forEach((e, i) => { const n = e.shape.reduce((a, b) => a * b, 1); sm['mimi_' + i] = e.dtype === 'bool' ? T(new Uint8Array(n).fill(e.key === 'first' ? 1 : 0), e.shape, 'bool') : e.dtype === 'int64' ? T(new BigInt64Array(n), e.shape, 'int64') : T(new Float32Array(n), e.shape); });
    const max = limite || Math.ceil((ids.length / M.tokens_per_second + M.gen_seconds_padding) * M.frame_rate); let lat = new Float32Array(L).fill(NaN), fin = null, att = [], premier = true;
    // l'avance prise avant de parler : 0,24 s si l'ordinateur est rapide, plus s'il l'est moins ; ensuite le son part tous les 4 pas
    let lot = vit < .55 ? 3 : vit < .85 ? 6 : vit < 1 ? 12 : Math.ceil((P.t.length / 20 * (vit - 1) + .8) / .08);
    // le décodeur n'a que 1,25 s de mémoire : au-delà de quelques pas à la fois, le début devient inaudible
    const son = async () => {
      if (!att.length) return; const q = att, bouts = []; att = []; lot = PAS;
      for (let k = 0; k < q.length; k += PAS) { const x = q.slice(k, k + PAS), z = new Float32Array(x.length * L); x.forEach((a, i) => z.set(a, i * L)); const o = await mimi.run({ latent: T(z, [1, x.length, L]), ...sm }); garde(o, sm); bouts.push(o.audio.data); if (moi !== tour) return; }
      const a = new Float32Array(bouts.reduce((t, b) => t + b.length, 0)); let p = 0; for (const b of bouts) { a.set(b, p); p += b.length; }
      if (premier) { premier = false; for (let i = 0, f = Math.min(a.length, M.sample_rate / 200); i < f; i++) a[i] *= i / f; }
      nb += a.length; for (let i = 0; i < a.length; i += 4) en += a[i] * a[i];
      if (id >= 0 && moi === tour) post({ k: 'a', id, a }, [a.buffer]);
    };
    for (let i = 0; i < max; i++) {
      await souffle(); if (moi !== tour) return false;
      const r = await main.run({ sequence: T(lat, [1, 1, L]), text_embeddings: vide, ...st }); garde(r, st);
      if (fin === null && i >= M.min_frames_before_eos && r.eos_logit.data[0] > M.eos_threshold) fin = i;
      if (fin !== null && i >= fin + P.fin) break;
      const x = new Float32Array(L); for (let k = 0; k < L; k++) x[k] = gauss() * ec;
      for (let q = 0; q < DEC; q++) { const v = (await flow.run({ c: r.conditioning, s: T(Float32Array.of(q / DEC), [1, 1]), t: T(Float32Array.of((q + 1) / DEC), [1, 1]), x: T(x.slice(), [1, L]) })).flow_dir.data; for (let k = 0; k < L; k++) x[k] += v[k] / DEC; } lat = x;
      att.push(lat); if (att.length >= lot) await son();
    }
    if (moi !== tour) return false; await son();
  }
  const s = nb / M.sample_rate, ms = performance.now() - t0; if (s > .5 && !limite) vit = id < 0 ? ms / 1000 / s : vit * .6 + ms / 1000 / s * .4;
  return { s, ms, e: Math.sqrt(en / Math.max(1, nb / 4)) };
}

self.onmessage = ({ data: d }) => {
  if (d.k === 'stop') { tour++; return; }
  if (d.k === 'cfg') { file = file.then(() => { PAS = d.pas; DEC = d.dec; TMP = d.tmp || .3; graine = d.graine || 1; }); return; }
  if (d.k === 'load') { charger(!!d.net).then(() => post({ k: 'ok', vit: +vit.toFixed(2) }), e => post({ k: 'err', m: String(e && e.message || e) })); return; }
  if (d.k === 'say') { const moi = tour; file = file.then(async () => { if (moi !== tour) return; await charger(false); if (moi !== tour) return; const r = await dire(d.id, d.t, moi); if (r) post({ k: 'end', id: d.id, ms: Math.round(r.ms), s: +r.s.toFixed(2) }); }).catch(e => post({ k: 'bad', id: d.id, m: String(e && e.message || e) })); }
};
