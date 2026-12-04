/* Globo Flow — rastreador de fala (mapa de âncoras).
 *
 * Recebe as palavras que a API de voz reconheceu e responde, em tempo real:
 *   - pos:       em que palavra do roteiro o apresentador está;
 *   - wpm:       ritmo da fala em palavras por minuto;
 *   - anchors:   âncoras já ditas (pendente → dita);
 *   - behind:    âncoras que ficaram para trás (sobem de prioridade e pulsam);
 *   - offScript: se o apresentador saiu do roteiro (improviso);
 *   - bridge:    frase curta sugerida para voltar ao roteiro;
 *   - cutPlan:   com o tempo apertado, o que é cortável e o que é essencial.
 *
 * É código puro (sem rede), testado em test/tracker.test.js.
 */
'use strict';

const CUE_RE = /\[(PAUSA|ÊNFASE|ENFASE|CÂMERA \d|CAMERA \d|VINHETA|ENTRA VT|SOBE SOM|CORTA)\]/gi;
const STOP = new Set(('a o e as os um uma uns umas de do da dos das no na nos nas em ao aos por para com sem que se ' +
  'mais mas como foi ser sao esta estao isso esse essa este aquele aquela tambem ja nao sim seu sua seus suas ' +
  'ele ela eles elas nos voce voces muito onde quando qual entre sobre ate desde apos antes depois ' +
  'pelo pela pelos pelas cada todo toda todos todas outro outra ainda apenas hoje').split(' '));

const NUMS = {
  zero: '0', um: '1', uma: '1', dois: '2', duas: '2', tres: '3', quatro: '4', cinco: '5', seis: '6', sete: '7',
  oito: '8', nove: '9', dez: '10', onze: '11', doze: '12', treze: '13', quatorze: '14', catorze: '14', quinze: '15',
  dezesseis: '16', dezessete: '17', dezoito: '18', dezenove: '19', vinte: '20', trinta: '30', quarenta: '40',
  cinquenta: '50', sessenta: '60', setenta: '70', oitenta: '80', noventa: '90', cem: '100'
};

const REF_WPM = 150;          
const OFF_WORDS = 8;           
const OFF_MS = 4000;           
const SEARCH_BACK = 25, SEARCH_AHEAD = 140;


function words(text) {
  return String(text || '').replace(CUE_RE, ' ').toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/r\$/g, ' ').replace(/(\d)[.,](?=\d{3}\b)/g, '$1')
    .replace(/[^a-z0-9%\s-]/g, ' ')
    .split(/[\s-]+/).filter(Boolean)
    .map((w) => NUMS[w] || w);
}

// Normalize numeric expressions only for anchor matching; keep script word offsets intact.
function normalizeAnchorNumbers(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (/^\d+$/.test(token) && tokens[i + 1] === 'mil') {
      out.push(String(Number(token) * 1000));
      i++;
    } else {
      out.push(token);
    }
  }
  return out;
}

function lev1(a, b) {
  
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

function stem(w) {
  return w.length >= 5 ? w.replace(/(oes|aes|ais|eis|res|es|s)$/, '').slice(0, 6) : w;
}
function levN(a, b, max) {
 
  if (Math.abs(a.length - b.length) > max) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return false;
    prev = cur;
  }
  return prev[b.length] <= max;
}
function same(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (/\d/.test(a) || /\d/.test(b)) return false;
  if (a.length >= 5 && b.length >= 5) {
    if (lev1(a, b)) return true;
    if (stem(a) === stem(b)) return true;
    if (a.length >= 8 && b.length >= 8) return levN(a, b, 2);
  }
  return false;
}
const FUZZY_TAIL = 8;      
const FUZZY_RATIO = 0.6;   
const READING_MS = 4000;   
const MAX_ANCHOR_GAP = 3;

class Tracker {
  constructor(script) {
    this.load(script);
    this.pos = 0;
    this.pace = [];
    this.lastFinalAt = null;
    this.interimText = null;
    this.interimAnchors = [];
    this.interimAt = null;
    this.interimStart = null;
    this.spoken = [];          
    this.lastMatchAt = null;
    this.aligned = false;
    this.missedSince = null;
    this.unmatched = 0;
    this.offScript = false;
    this.bridge = null;
    this.elapsedSec = 0;
    this.states = {};
    (this.script.anchors || []).forEach((a) => { this.states[a.id] = 'pendente'; });
  }

  
  load(script) {
    const prev = this.states || {};
    const old = this.words ? { script: this.script, pos: this.pos, blockStart: this.blockStart, wordBlock: this.wordBlock, total: this.words.length } : null;
    this.script = script || { blocks: [], anchors: [] };
    this.words = []; this.wordBlock = []; this.blockStart = [];
    (this.script.blocks || []).forEach((b, i) => {
      this.blockStart.push(this.words.length);
      words(b.text).forEach((w) => { this.words.push(w); this.wordBlock.push(i); });
    });
    this.anchorInfo = (this.script.anchors || []).map((a) => {
      const bi = this.script.blocks.findIndex((b) => b.id === a.blockId);
      const toks = words(a.text);
      const normalized = normalizeAnchorNumbers(toks);
      const key = normalized.filter((w) => !STOP.has(w));
      let start = -1;
      if (bi >= 0) {
        const s = this.blockStart[bi], e = bi + 1 < this.blockStart.length ? this.blockStart[bi + 1] : this.words.length;
        for (let i = s; i <= e - toks.length && start < 0; i++) {
          if (toks.every((t, k) => this.words[i + k] === t)) start = i;
        }
        if (start < 0) start = s;
      }
      return { a, block: bi, start, end: start + toks.length, key: key.length ? key : normalized };
    });
    if (this.states) {
      this.states = {};
      (this.script.anchors || []).forEach((a) => { this.states[a.id] = prev[a.id] || 'pendente'; });
    }
    if (old && typeof old.pos === 'number') {
      this.clearInterim();
      this.pos = this.remap(old);
      this.unmatched = 0;
      this.missedSince = null;
      this.offScript = false;
      this.bridge = null;
      if (this.spoken && this.spoken.length >= 3) this.align(); // ajusta pelo que acabou de ser dito
    }
  }

  
  remap(old) {
    if (!old.total || !this.words.length) return 0;
    if (old.pos >= old.total) return this.words.length;
    const ob = old.wordBlock[Math.max(0, Math.min(old.pos, old.total - 1))];
    const offset = old.pos - old.blockStart[ob];
    const oldBlocks = old.script.blocks || [], blocks = this.script.blocks || [];
    for (let k = ob; k < oldBlocks.length; k++) {
      const nb = blocks.findIndex((b) => b.id === oldBlocks[k].id);
      if (nb < 0) continue; // tópico apagado: vai para o começo do próximo que ainda existe
      const start = this.blockStart[nb], end = nb + 1 < this.blockStart.length ? this.blockStart[nb + 1] : this.words.length;
      return k === ob ? Math.min(start + offset, end) : start;
    }
    return this.words.length;
  }

  setAnchor(id, state) { if (this.states[id]) this.states[id] = state; }
  clearInterim() {
    this.interimText = null;
    this.interimAnchors = [];
    this.interimAt = null;
    this.interimStart = null;
  }
  setPosition(wordIndex) {
    this.pos = Math.max(0, Math.min(this.words.length, wordIndex | 0));
    this.unmatched = 0;
    this.spoken = [];
    this.pace = [];
    this.lastFinalAt = null;
    this.clearInterim();
    this.lastMatchAt = null;
    this.aligned = false;
    this.missedSince = null;
    this.offScript = false;
    this.bridge = null;
  }
  setClock(elapsedSec) { this.elapsedSec = Math.max(0, +elapsedSec || 0); }

  
  push(text, isFinal, now) {
    now = now ?? Date.now();
    if (!isFinal) {
      // Parciais substituem a hipótese anterior; nunca confirmam âncoras ou ritmo.
      if (text === this.interimText && now - this.interimAt < READING_MS) return this.snapshot(now);
      if (now - this.interimAt >= READING_MS) this.interimStart = null;
      this.interimText = text;
      this.interimAt = now;
      this.interimAnchors = [];
      const hypothesis = words(text);
      if (!hypothesis.length) return this.snapshot(now);
      const committed = this.spoken, pos = this.pos;
      if (this.interimStart === null) this.interimStart = pos;
      this.spoken = committed.concat(hypothesis.map((w) => ({ w, t: now })));
      // O provedor reenvia a frase parcial inteira, inclusive a última palavra ainda instável.
      // Avance pelo prefixo exato a partir do início do segmento sem esperar essa palavra.
      let exact = 0;
      while (exact < hypothesis.length && hypothesis[exact] === this.words[this.interimStart + exact]) exact++;
      const prefixEnd = this.interimStart + exact;
      const exactAdvance = !this.offScript && prefixEnd > pos &&
        (exact >= 2 || (exact === 1 && hypothesis[0].length >= 5 && !STOP.has(hypothesis[0])));
      if (exactAdvance) this.pos = prefixEnd;
      const matched = exactAdvance || this.align();
      const recent = this.spoken.filter((word) => now - word.t < READING_MS);
      this.interimAnchors = this.matchAnchors(recent);
      this.spoken = committed;
      this.pos = this.offScript ? pos : Math.max(pos, this.pos);
      this.aligned = matched;
      if (matched) this.lastMatchAt = now;
      return this.snapshot(now);
    }
    this.clearInterim();
    const ws = words(text);
    if (!ws.length) return this.snapshot(now);
    if (this.lastFinalAt !== null && now > this.lastFinalAt) {
      this.pace.push({ count: ws.length, start: this.lastFinalAt, end: now });
    }
    this.lastFinalAt = now;
    this.pace = this.pace.filter((x) => now - x.end < 10000);
    ws.forEach((w) => this.spoken.push({ w, t: now }));
    this.spoken = this.spoken.slice(-60);

    const matched = this.align();
    this.aligned = matched;
    if (matched) {
      this.unmatched = 0;
      this.lastMatchAt = now;
      this.missedSince = null;
    } else {
      this.unmatched += ws.length;
      if (this.missedSince === null) this.missedSince = this.lastMatchAt ?? now;
    }

    this.markAnchors();
    const wasOff = this.offScript;
    this.offScript = !matched && this.pos < this.words.length && this.unmatched >= OFF_WORDS && now - this.missedSince >= OFF_MS;
    if (this.offScript && !wasOff) this.bridge = this.makeBridge();
    if (!this.offScript) this.bridge = null;
    return this.snapshot(now);
  }

  
  align() {
    const now = this.spoken[this.spoken.length - 1].t;
    const recent = this.spoken.filter((x) => now - x.t < READING_MS);
    const tail = recent.slice(-4).map((x) => x.w);
    if (tail.length < 3) {
      // começo da fala: aceita 2 palavras se baterem exatamente
      if (tail.length < 2) return false;
    }
    const n = tail.length;
    const from = Math.max(0, this.pos - SEARCH_BACK), to = Math.min(this.words.length - 1, this.pos + SEARCH_AHEAD);
    let best = -1, bestScore = 0, bestDist = 1e9;
    for (let i = from; i <= to; i++) {
      let score = 0;
      for (let j = 0; j < n; j++) if (same(this.words[i + j], tail[j])) score++;
      const dist = Math.abs(i - this.pos);
      if ((this.offScript && i + n <= this.pos) || !same(this.words[i + n - 1], tail[n - 1])) continue;
      if (score > bestScore || (score === bestScore && dist < bestDist)) { best = i; bestScore = score; bestDist = dist; }
    }
    const need = n >= 4 ? 3 : n;
    if (best >= 0 && bestScore >= need) { this.pos = Math.max(this.pos, Math.min(this.words.length, best + n)); return true; }
    return this.alignLoose(recent);
  }

  
  alignLoose(spoken) {
    if (STOP.has(spoken[spoken.length - 1].w)) return false;
    const recent = spoken.map((x) => x.w).filter((w) => !STOP.has(w)).slice(-FUZZY_TAIL);
    let best = null;
    const from = Math.max(0, this.pos - SEARCH_BACK);
    const to = Math.min(this.words.length - 1, this.pos + SEARCH_AHEAD);
    // Sufixos curtos permitem retomar após gagueira, correção ou frase pulada.
    for (let size = 3; size <= recent.length; size++) {
      const tail = recent.slice(-size);
      for (let i = from; i <= to; i++) {
        let k = i, hits = 0, last = -1, lastInput = -1;
        const lim = Math.min(this.words.length, i + size * 2 + 4);
        for (let j = 0; j < tail.length; j++) {
          let found = -1;
          for (let m = k; m < Math.min(lim, k + 5); m++) {
            if (same(this.words[m], tail[j])) { found = m; break; }
          }
          if (found >= 0) { hits++; last = found; lastInput = j; k = found + 1; }
        }
        if (hits < Math.max(3, Math.ceil(size * FUZZY_RATIO)) || lastInput !== size - 1) continue;
        if (this.offScript && last < this.pos) continue;
        const score = hits - (size - hits) * 0.6;
        const dist = Math.abs(i - this.pos);
        if (!best || score > best.score || (score === best.score && dist < best.dist)) {
          best = { score, last, dist };
        }
      }
    }
    if (!best) return false;
    this.pos = Math.max(this.pos, Math.min(this.words.length, best.last + 1));
    return true;
  }

  markAnchors() {
    this.matchAnchors(this.spoken).forEach((id) => { this.states[id] = 'dita'; });
  }

  matchAnchors(spoken) {
    const recent = normalizeAnchorNumbers(spoken.slice(-60).map((x) => x.w));
    const matches = [];
    this.anchorInfo.forEach((info) => {
      if (this.states[info.a.id] !== 'pendente' || !info.key.length) return;
      let from = 0, matched = true, first = true;
      for (const token of info.key) {
        let found = -1;
        const start = first ? 0 : from;
        const end = first ? recent.length : Math.min(recent.length, from + MAX_ANCHOR_GAP + 1);
        for (let i = start; i < end; i++) {
          if (same(recent[i], token)) { found = i; break; }
        }
        if (found < 0) { matched = false; break; }
        from = found + 1;
        first = false;
      }
      if (matched) matches.push(info.a.id);
    });
    return matches;
  }

  behind() {
    return this.anchorInfo
      .filter((i) => this.states[i.a.id] === 'pendente' && i.end > 0 && i.end + 3 < this.pos)
      .sort((x, y) => Number(y.a.priority === 'essencial') - Number(x.a.priority === 'essencial') || x.start - y.start)
      .map((i) => i.a.id);
  }

  wpm(now) {
    const recent = this.pace.filter((x) => now - x.end < 10000);
    if (!recent.length) return null;
    let count = 0, duration = 0;
    for (const x of recent) {
      const overlap = x.end - Math.max(x.start, now - 10000);
      count += x.count * overlap / (x.end - x.start);
      duration += overlap;
    }
    if (duration < 1500) return null;
    return Math.round(count / duration * 60000);
  }

 
  makeBridge() {
    const pending = this.anchorInfo.filter((i) => this.states[i.a.id] === 'pendente' && i.block >= 0);
    const late = pending.filter((i) => i.end > 0 && i.end + 3 < this.pos).sort((a, b) => a.start - b.start);
    const ahead = pending.filter((i) => !(i.end > 0 && i.end + 3 < this.pos)).sort((a, b) => a.start - b.start);
    // Nunca deixe uma informação essencial esquecida atrás de uma cortável.
    const pick = late.find((i) => i.a.priority === 'essencial') ||
      ahead.find((i) => i.a.priority === 'essencial') || ahead[0] || late[0];
    const block = this.wordBlock[Math.min(this.pos, this.words.length - 1)] || 0;
    const resume = this.resumeText(this.pos);
    if (!pick) {
      return { text: 'Retomando o nosso roteiro…', anchorId: null, resumeAt: this.pos, resumeBlock: block, resumeText: resume };
    }
    const a = pick.a, isLate = late.includes(pick);
    const subject = String(a.text || a.label || '').trim();
    const label = String(a.label || subject).trim();
    const templates = {
      nome: 'Retomando uma informação importante: ' + subject + '.',
      data: 'Vale lembrar também a data: ' + subject + '.',
      valor: 'Outro dado importante é ' + subject + '.',
      numero: 'Outro número importante é ' + subject + '.',
      cta: 'Antes de continuar, um lembrete: ' + subject + '.',
      encerramento: 'Para concluir, vamos ao encerramento.'
    };
    const text = templates[a.type] || (isLate
      ? 'Antes de seguir, precisamos retomar: ' + label + '.'
      : 'Agora, vamos ao próximo ponto: ' + label + '.');
    return {
      text, anchorId: a.id, anchorLabel: label,
      resumeAt: isLate ? pick.start : this.pos,
      resumeBlock: isLate ? pick.block : block,
      resumeText: isLate ? this.resumeText(pick.start) : resume
    };
  }

  resumeText(from) {
    const b = this.wordBlock[Math.min(from, this.words.length - 1)];
    const block = this.script.blocks[b];
    if (!block) return '';
    const plain = String(block.text).replace(CUE_RE, ' ').replace(/\s{2,}/g, ' ').trim();
    const sentences = plain.match(/[^.!?]+[.!?]*/g) || [plain];
    let count = this.blockStart[b];
    for (const s of sentences) {
      const n = words(s).length;
      if (count + n > from) return s.trim();
      count += n;
    }
    return sentences[sentences.length - 1].trim();
  }

  
  cutPlan() {
    const duration = +this.script.durationSec || 0;
    if (!duration) return { tight: false };
    const remainingSec = duration - this.elapsedSec;
    const needSec = Math.max(0, this.words.length - this.pos) / REF_WPM * 60;
    const deficitSec = Math.round(needSec - remainingSec);
    if (deficitSec <= Math.max(5, duration * 0.05)) return { tight: false, deficitSec: Math.max(0, deficitSec) };

    const cur = this.wordBlock[Math.min(this.pos, this.words.length - 1)] || 0;
    const pending = this.anchorInfo.filter((i) => this.states[i.a.id] === 'pendente');
    const essential = pending.filter((i) => i.a.priority === 'essencial').map((i) => i.a.id);
    const cuttable = pending.filter((i) => i.block >= cur && i.a.priority !== 'essencial').map((i) => i.a.id);
    const cuttableBlocks = (this.script.blocks || []).map((b, i) => ({ b, i }))
      .filter(({ i }) => i > cur && !this.anchorInfo.some((a) =>
        a.block === i && a.a.priority === 'essencial' && this.states[a.a.id] === 'pendente'))
      .map(({ b }) => ({
        id: b.id, title: b.title, saveSec: Math.round(words(b.text).length / REF_WPM * 60)
      }))
      .sort((a, b) => b.saveSec - a.saveSec);
    let estimatedSavedSec = 0;
    const suggestedCuts = [];
    for (const block of cuttableBlocks) {
      if (estimatedSavedSec >= deficitSec) break;
      suggestedCuts.push(block.id);
      estimatedSavedSec += block.saveSec;
    }
    return {
      tight: true, deficitSec, essential, cuttable, cuttableBlocks,
      suggestedCuts, estimatedSavedSec, enoughCuts: estimatedSavedSec >= deficitSec
    };
  }

    snapshot(now) {
    const block = this.wordBlock[Math.min(this.pos, this.words.length - 1)] || 0;
    const topico = (this.script.blocks || [])[block] || {};
    return {
      pos: this.pos,
      total: this.words.length,
      block: block,
      blockId: topico.id || null,       // tópico atual (para o título mudar pela fala)
      blockTitle: topico.title || '',
      wpm: this.wpm(now ?? Date.now()),
      // a fala está batendo com o roteiro agora (usado para começar a rolar sozinho)
      reading: this.aligned && !this.offScript && (now ?? Date.now()) - this.lastMatchAt < READING_MS,
      anchors: Object.assign({}, this.states),
      interimAnchors: (now ?? Date.now()) - this.interimAt < READING_MS
        ? this.interimAnchors.filter((id) => this.states[id] === 'pendente') : [],
      behind: this.behind(),
      offScript: this.offScript,
      bridge: this.bridge,
      cutPlan: this.cutPlan()
    };
  }
}

module.exports = { Tracker, words, same, stem };

