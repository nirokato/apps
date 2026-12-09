// Cactus engine worker: owns the WebAssembly module and the weights, so no
// model call ever blocks the page. The needle, whistle and cactus projects
// each ship an identical copy of this file; change all three together.
//
// Messages in:
//   {type:'load', models:['needle3', ...]}
//   {type:'call', id, op, ...args}     op is one of the keys of OPS below
// Messages out:
//   {type:'progress', part, received, total, cached}
//   {type:'ready', models}
//   {type:'result', id, value, ms}
//   {type:'error', id, message}

importScripts('./vendor/cactus.js');

const ENGINE_WASM = './vendor/cactus.wasm';

// Weights come straight from Hugging Face, each pinned to one commit and
// checked against its SHA-256 before it reaches the engine. To move a model to
// new weights, change its url, size and sha256 together.
const MODELS = {
  needle3: {
    file: 'needle3.cact',
    url: 'https://huggingface.co/Cactus-Compute/needle3/resolve/c95d25b4efa1e9601e785d92438e4ade0dbddbf8/needle3.cact',
    size: 35335380,
    sha256: 'c9d915eca282ed42d1a09b143b592adb4cc6744ffe2d294adf5cfc5548170c38',
    flag: 1, // CACTUS_TEXT
  },
  whistle: {
    file: 'whistle.cact',
    url: 'https://huggingface.co/Cactus-Compute/whistle/resolve/88cb00eeb8928ddbcd410b491584f938ba030b07/whistle.cact',
    size: 16919407,
    sha256: 'b6e02f048568ac5d01a2042556c658061e699acbc0aa2a1439f52f3d461dffeb',
    flag: 2, // CACTUS_SPEECH
  },
  mirage: {
    file: 'mirage.cact',
    url: 'https://huggingface.co/Cactus-Compute/mirage/resolve/3d03cee88c0acbe4e71b94b567ab14e6e55f40c9/mirage.cact',
    size: 21611043,
    sha256: '4249a0f7515272ff76b9414bec17d7e7daf84b15b66c7fb4f17fce1e66f9f237',
    flag: 4, // CACTUS_VISION
  },
};

// The downloads answer `cache-control: no-store`, so the HTTP cache never
// keeps them. Cache Storage does: one cache per model and pin, and caches left
// by an older pin of the same model are dropped on load.
const cachePrefix = (name) => `cactus-weights-${name}-`;

let M = null;        // Emscripten module
let starting = null; // in-flight engine start
let queue = Promise.resolve(); // loads and calls run one at a time
const loaded = new Set();
let outPtr = 0;
let outCap = 0;

function progress(part, received, total, cached = false) {
  postMessage({ type: 'progress', part, received, total, cached });
}

async function fetchBytes(url, part, expectedSize) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${part}: HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || expectedSize || 0;
  if (!res.body) {
    const all = new Uint8Array(await res.arrayBuffer());
    progress(part, all.length, all.length);
    return all;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    progress(part, received, total);
  }
  const bytes = new Uint8Array(received);
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.length; }
  progress(part, received, received);
  return bytes;
}

async function sha256Hex(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

// Cache Storage is missing or throws in some private windows; the model then
// simply downloads each visit.
async function openCache(name, model) {
  const prefix = cachePrefix(name);
  const current = prefix + model.sha256.slice(0, 12);
  try {
    for (const key of await caches.keys()) {
      if (key.startsWith(prefix) && key !== current) await caches.delete(key);
    }
    return await caches.open(current);
  } catch {
    return null;
  }
}

async function loadWeights(name) {
  const model = MODELS[name];
  const cache = await openCache(name, model);
  if (cache) {
    try {
      const hit = await cache.match(model.url);
      if (hit) {
        const bytes = new Uint8Array(await hit.arrayBuffer());
        if (await sha256Hex(bytes) === model.sha256) {
          progress(name, bytes.length, bytes.length, true);
          return bytes;
        }
        await cache.delete(model.url);
      }
    } catch { /* fall through to the network */ }
  }
  const bytes = await fetchBytes(model.url, name, model.size);
  if (await sha256Hex(bytes) !== model.sha256) {
    throw new Error(`${model.file} failed its checksum; the download was cut short or altered`);
  }
  if (cache) {
    try {
      await cache.put(model.url, new Response(bytes, {
        headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) },
      }));
    } catch { /* over quota: keep going uncached */ }
  }
  return bytes;
}

// ---- heap helpers. Read M.HEAPU8 fresh after every malloc: growing the heap
// replaces the buffer.

const encoder = new TextEncoder();

function alloc(size) {
  const ptr = M._malloc(Math.max(1, size));
  if (!ptr) throw new Error('out of memory');
  return ptr;
}

// A NUL-terminated copy of a string. Without `always`, null/undefined/'' become
// a null pointer, which the engine reads as "not given".
function cstr(text, frees, always = false) {
  if (text === null || text === undefined || text === '') {
    if (!always) return 0;
    text = '';
  }
  const bytes = encoder.encode(String(text));
  const ptr = alloc(bytes.length + 1);
  M.HEAPU8.set(bytes, ptr);
  M.HEAPU8[ptr + bytes.length] = 0;
  frees.push(ptr);
  return ptr;
}

function floats(pcm, frees) {
  const ptr = alloc(pcm.length * 4);
  // The module exports only HEAPU8, so make the float view over its buffer.
  new Float32Array(M.HEAPU8.buffer, ptr, pcm.length).set(pcm);
  frees.push(ptr);
  return ptr;
}

function readString(ptr, max) {
  const heap = M.HEAPU8;
  let end = ptr;
  const limit = ptr + max;
  while (end < limit && heap[end] !== 0) end++;
  // Copy out of the heap: TextDecoder refuses views on a growable buffer in some browsers.
  return new TextDecoder().decode(heap.slice(ptr, end));
}

function lastError(fallback) {
  const ptr = M._cactus_last_error();
  return (ptr && readString(ptr, 4096)) || fallback;
}

function reserve(bytes) {
  if (bytes <= outCap) return;
  if (outPtr) M._free(outPtr);
  outPtr = alloc(bytes);
  outCap = bytes;
}

function jsonResult(code, what) {
  if (code < 0) throw new Error(lastError(`${what} failed`));
  return JSON.parse(readString(outPtr, outCap));
}

function withHeap(fn) {
  const frees = [];
  try {
    return fn(frees);
  } finally {
    for (const ptr of frees) M._free(ptr);
  }
}

function need(flag, what) {
  if (!(M && (M._cactus_models() & flag))) throw new Error(`${what} is not loaded`);
}

const joinKeywords = (keywords) => (Array.isArray(keywords) ? keywords.join('\n') : keywords);
// Whistle's own binding budgets 4 KB of JSON per second of audio.
const speechBytes = (samples) => Math.max(1 << 18, Math.ceil(samples / 16000) * 4096);

// ---- operations

const OPS = {
  // Needle: fix the system facts and the tool list. Costs a second or two.
  init({ system, tools }) {
    need(1, 'Needle');
    return withHeap((frees) => {
      const toolsJson = typeof tools === 'string' ? tools : JSON.stringify(tools || []);
      const code = M._cactus_init(cstr(system, frees, true), cstr(toolsJson, frees), 0);
      if (code < 0) throw new Error(lastError('cactus_init failed'));
      return { prefix_tokens: code };
    });
  },

  // Needle: one turn. Give `text`, or `pcm` (16 kHz mono Float32Array) to have
  // Whistle hear the request first. `fresh` forgets the earlier turns.
  complete({ text, pcm, fresh, maxTokens, language, keywords }) {
    need(1, 'Needle');
    if (fresh) M._cactus_reset();
    return withHeap((frees) => {
      let code;
      if (pcm) {
        need(2, 'Whistle');
        reserve(speechBytes(pcm.length));
        M._cactus_set_audio(cstr(language, frees), cstr(joinKeywords(keywords), frees), 0);
        code = M._cactus_complete(0, floats(pcm, frees), pcm.length, maxTokens || 512, outPtr, outCap);
      } else {
        code = M._cactus_complete(cstr(text, frees, true), 0, 0, maxTokens || 512, outPtr, outCap);
      }
      return jsonResult(code, 'cactus_complete');
    });
  },

  reset() {
    M._cactus_reset();
    return null;
  },

  // Needle: one text embedding as a Float32Array.
  embed({ text }) {
    need(1, 'Needle');
    return withHeap((frees) => {
      const input = cstr(text, frees, true);
      const dim = M._cactus_embed(input, 0, 0, 0, 0);
      if (dim <= 0) throw new Error(lastError(`cactus_embed failed (code ${dim})`));
      const ptr = alloc(dim * 4);
      frees.push(ptr);
      if (M._cactus_embed(input, 0, 0, ptr, dim) !== dim) throw new Error(lastError('cactus_embed failed'));
      return new Float32Array(M.HEAPU8.buffer.slice(ptr, ptr + dim * 4));
    });
  },

  // Whistle: a whole clip at once.
  transcribe({ pcm, language, keywords, words }) {
    need(2, 'Whistle');
    reserve(speechBytes(pcm.length));
    return withHeap((frees) => jsonResult(
      M._cactus_transcribe(floats(pcm, frees), pcm.length, cstr(language, frees),
        cstr(joinKeywords(keywords), frees), words ? 1 : 0, outPtr, outCap),
      'cactus_transcribe'));
  },

  // Whistle: live audio, about a second per chunk. Each answer has the text
  // this chunk committed and the still-unconfirmed `pending` tail.
  stream({ pcm, language, keywords }) {
    need(2, 'Whistle');
    return withHeap((frees) => jsonResult(
      M._cactus_stream_transcribe_process(floats(pcm, frees), pcm.length, cstr(language, frees),
        cstr(joinKeywords(keywords), frees), outPtr, outCap),
      'cactus_stream_transcribe_process'));
  },

  streamStop() {
    need(2, 'Whistle');
    return jsonResult(M._cactus_stream_transcribe_stop(outPtr, outCap), 'cactus_stream_transcribe_stop');
  },

  // Mirage: `rgb` is width * height * 3 bytes.
  describe({ rgb, width, height }) {
    need(4, 'Mirage');
    reserve(16 << 20); // what Cactus's own Python binding allocates
    return withHeap((frees) => {
      const ptr = alloc(rgb.length);
      frees.push(ptr);
      M.HEAPU8.set(rgb, ptr);
      return jsonResult(M._cactus_describe(ptr, width, height, cstr('{}', frees), 0, 0, outPtr, outCap), 'cactus_describe');
    });
  },
};

async function startEngine() {
  if (M) return;
  if (!starting) {
    starting = (async () => {
      // Fetch the .wasm ourselves so the page can show byte progress.
      const wasmBinary = await fetchBytes(ENGINE_WASM, 'engine');
      M = await createCactus({ wasmBinary });
      reserve(1 << 20);
    })().finally(() => { starting = null; });
  }
  await starting;
}

async function load(models) {
  for (const name of models) {
    if (!MODELS[name]) throw new Error(`unknown model: ${name}`);
  }
  await startEngine();
  for (const name of models) {
    if (loaded.has(name)) continue;
    const weights = await loadWeights(name);
    const ptr = alloc(weights.length);
    M.HEAPU8.set(weights, ptr);
    const code = M._cactus_load(ptr, BigInt(weights.length));
    M._free(ptr);
    if (code < 0) throw new Error(lastError(`cactus_load failed for ${MODELS[name].file}`));
    if (!(M._cactus_models() & MODELS[name].flag)) throw new Error(`${MODELS[name].file} is not the model it claims to be`);
    loaded.add(name);
  }
}

self.onmessage = ({ data }) => {
  queue = queue.then(async () => {
    try {
      if (data.type === 'load') {
        await load(data.models || []);
        postMessage({ type: 'ready', models: [...loaded] });
      } else if (data.type === 'call') {
        const op = OPS[data.op];
        if (!op) throw new Error(`unknown op: ${data.op}`);
        if (!M) throw new Error('the engine is not loaded');
        const started = performance.now();
        const value = op(data);
        const ms = performance.now() - started;
        postMessage({ type: 'result', id: data.id, value, ms }, value instanceof Float32Array ? [value.buffer] : []);
      }
    } catch (err) {
      postMessage({ type: 'error', id: data.id ?? null, message: String(err?.message || err) });
    }
  });
};
