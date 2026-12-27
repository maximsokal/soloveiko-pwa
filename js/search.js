import {t as tr} from './locale.js';
const clusters = new Intl.Segmenter('und', { granularity: 'grapheme' });
const fold = s => s.normalize('NFC').toLowerCase().replace(/[’ʼ]/gu, "'").replaceAll('ς','σ');
const points = s => Array.from(s).length;

export function excerpt(text, from, to) {
  let a = from, b = to;
  for (let n = 0; n < 40 && a; n++) {
    if (a >= 2 && text.codePointAt(a-2) > 65535) a -= 2;
    else a--;
  }
  for (let n = 0; n < 40 && b < text.length; n++) b += text.codePointAt(b) > 65535 ? 2 : 1;
  return [text.slice(a,from), text.slice(from,to), text.slice(to,b)];
}

// Retain only the suffix that might grow into a match in the next slice.
// Both transformed and source JS indices are UTF-16. cp counts original points.
export async function searchBook(count, read, query, page, signal) {
  const hits = [];
  let skipped = 0, remaining = page * 100;
  const needle = Array.from(clusters.segment(query), x => fold(x.segment)).join('');
  if (!needle) return { hits, skipped };
  let deadline = performance.now() + 8;
  const yieldTask = async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
    signal.throwIfAborted();
    deadline = performance.now() + 8;
  };
  for (let index = 0; index < count; index++) {
    signal.throwIfAborted();
    if (performance.now() >= deadline) await yieldTask();
    const text = await read(index);
    signal.throwIfAborted();
    if (!text) { skipped++; continue; }
    let chunk = '', cp = 0, boundary = new Map(), last = -1, base = 0;
    function scan() {
      for (let i = chunk.indexOf(needle); i >= 0; i = chunk.indexOf(needle, i+1)) {
        const a = boundary.get(i), b = boundary.get(i + needle.length);
        if (!a || !b || a.cp <= last) continue;
        last = a.cp;
        if (remaining) { remaining--; continue; }
        if (hits.length === 100) return true;
        hits.push({ index, start:a.cp, end:b.cp, context:excerpt(text,a.u,b.u) });
      }
      let cut = Math.max(0,chunk.length - needle.length + 1);
      while (cut && !boundary.has(cut)) cut--;
      chunk = chunk.slice(cut);
      const carry = new Map();
      for (const [key,value] of boundary) if (key >= cut) carry.set(key-cut,value);
      boundary = carry;
      base = cp;
      return false;
    }
    for (const {segment,index:u} of clusters.segment(text)) {
      boundary.set(chunk.length,{cp,u});
      chunk += fold(segment);
      cp += segment.length === 1 ? 1 : points(segment);
      if (cp-base >= 8192 || ((cp & 127) === 0 && performance.now() >= deadline)) {
        boundary.set(chunk.length,{cp,u:u+segment.length});
        if (scan()) return {hits,skipped,more:true};
        await yieldTask();
      }
    }
    boundary.set(chunk.length,{cp,u:text.length});
    if (scan()) return {hits,skipped,more:true};
  }
  return {hits,skipped,more:false};
}

export function bindSearch(state, player, reader, browse, invalidate) {
  const el = id => document.getElementById(id);
  const input = el('search-text'), list = el('search-list'), status = el('search-status');
  const prev = el('hit-prev'), next = el('hit-next'), nav = el('search-nav');
  let controller, timer, page, active, result;
  function reset() {
    clearTimeout(timer);
    controller?.abort();
    list.replaceChildren();
    status.textContent = '';
    nav.hidden = true;
    active = -1;
    result = null;
    invalidate();
    reader.clearHit();
  }
  function choose(i) {
    if (!result?.hits[i]) return;
    list.children[active]?.firstChild.removeAttribute('aria-current');
    active = i;
    const target = list.children[i].firstChild;
    target.setAttribute('aria-current','true');
    list.scrollTop = target.offsetTop - list.firstChild.firstChild.offsetTop;
    browse(result.hits[i]);
  }
  async function run(number, edge) {
    reset();
    page = number;
    controller = new AbortController();
    const {signal} = controller;
    const query = input.value.trim();
    if (!query) return;
    if (Array.from(query).length > 256) {
      status.textContent = tr('Введіть до 256 символів');
      return;
    }
    const {loadToken,chapters} = state;
    const generation = player.generation;
    status.textContent = tr('Шукаємо…');
    try {
      const found = await searchBook(chapters.length, async index => {
        const row = await reader.read(index);
        return row.sha ? row.text : null;
      }, query, page, signal);
      if (signal.aborted || state.loadToken !== loadToken || player.generation !== generation) return;
      result = found;
      const {hits,more,skipped} = found;
      status.textContent = (hits.length ? tr('Збіги ') + (page*100+1) + '–' + (page*100+hits.length)
        + (more ? tr(' · є ще') : '') : tr('Збігів немає')) + (skipped ? tr(' · Пропущено глав: ')+skipped : '');
      nav.hidden = !hits.length;
      hits.forEach((hit,i) => {
        const li = document.createElement('li'), button = document.createElement('button');
        const mark = document.createElement('mark');
        const [left,text,right] = hit.context;
        mark.textContent = text;
        button.append(chapters[hit.index].title, ' · ', left, mark, right);
        button.onclick = () => choose(i);
        li.append(button);
        list.append(li);
      });
      if (edge) choose(edge > 0 ? 0 : hits.length-1);
    } catch {
      if (!signal.aborted) status.textContent = tr('Пошук недоступний');
    }
  }
  input.oninput = () => {
    reset();
    timer = setTimeout(() => run(0),180);
  };
  prev.onclick = () => {
    if (active > 0) choose(active-1);
    else if (page) run(page-1,-1);
    else choose(0);
  };
  next.onclick = () => {
    if (active+1 < result.hits.length) choose(active+1);
    else if (result.more) run(page+1,1);
  };
  el('reader').addEventListener('readerclose', () => { input.value = ''; reset(); });
}
