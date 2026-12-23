// All coordinates are in the rendered page's pixel space, including the SVG viewBox.
const svgNS = "http://www.w3.org/2000/svg";

const mathToken = /[\p{Sm}\p{Co}⁰-₟²³¹^_\u{1d400}-\u{1d7ff}]|\p{Script=Greek}|\\[a-z]+|(?:\b\w|sin|cos|log|exp)\(|^[-*/]$|https?:|www\.|doi:|@/iu;
const prose = /\p{L}{3}|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Hangul}]{2}/u;
const readable = /\p{L}{3}|[a-z]{2}-|^(?:an|as|at|be|by|if|in|is|it|of|on|or|to|we)$|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Hangul}]{2}/iu;
const identifier = /^(?:arxiv:\s*\d|\/\s*\/\s*\w+\s*\.|(?:https?\s*:|www\.|doi:)\s*\S*$|\S+@\S+$)/i;
const operator = /^(?:(?:sin|cos|tan|log|exp|lim|min|max|arg\s*(?:min|max)|attn|MoE|Dec|Concat)\b[\s()[\]{},.]*)+$/i;

// Compare with the text-free page to recover ink color and real word gaps.
// Formula fonts are separated earlier. For mixed text runs use the ink gaps around each expression.
function proseSpans(line, printed, blank) {
  const {x, y, size, end, text} = line;
  const left = Math.floor(x) - 1, top = Math.floor(y - size * .86);
  const width = Math.ceil(end) + 1 - left, height = Math.ceil(y + size * .27) - top;
  if (width <= 0 || height <= 0 || width > printed.canvas.width || height > printed.canvas.height) return [];
  const ink = printed.getImageData(left, top, width, height).data;
  const paper = blank.getImageData(left, top, width, height).data;
  const columns = new Uint8Array(width);
  let contrast = 0, color;
  for (let i = 0; i < ink.length; i += 4) {
    const diff = Math.abs(ink[i] - paper[i]) + Math.abs(ink[i+1] - paper[i+1]) + Math.abs(ink[i+2] - paper[i+2]);
    if (diff > 24) columns[i/4 % width] = 1;
    if (diff > contrast) {
      contrast = diff;
      color = 'rgb(' + ink[i] + ',' + ink[i+1] + ',' + ink[i+2] + ')';
    }
  }
  if (contrast < 24) return [];
  const span = {...line, top, height, color};
  const words = text.split(/\s+/);
  if (!words.some(word => mathToken.test(word))) return [span];
  const protectedWords = new Set();
  for (const [i, word] of words.entries()) {
    if (!mathToken.test(word)) continue;
    protectedWords.add(i);
    if (/^[\p{Sm}*/-]/u.test(word) && !prose.test(words[i-1] || "")) protectedWords.add(i-1);
    if (/[\p{Sm}*/-]$/u.test(word) && !prose.test(words[i+1] || "")) protectedWords.add(i+1);
  }
  const gaps = [];
  let last = -1;
  for (let col = 0; col < width; col++) {
    if (!columns[col]) continue;
    if (last >= 0 && col - last - 1 > size * .1) gaps.push([left + last + 1, left + col]);
    last = col;
  }
  if (gaps.length < words.length - 1) return [{...span, below:true}];
  const cuts = gaps.sort((a,b) => (b[1]-b[0]) - (a[1]-a[0])).slice(0,words.length-1).sort((a,b) => a[0]-b[0]);
  const sides = [];
  for (let i = 0; i < words.length;) {
    if (protectedWords.has(i)) { i++; continue; }
    const start = i;
    while (i < words.length && !protectedWords.has(i)) i++;
    const part = words.slice(start,i).join(" ");
    if (!readable.test(part)) continue;
    sides.push({...span, text:part, x:start ? cuts[start-1][1] : x, end:cuts[i-1]?.[0] ?? end,
      before:span.before || start > 0, after:span.after || i < words.length});
  }
  return sides;
}

function proseBlocks(sheet, viewport, {items, styles}, pdfjs, printed, blank) {
  const runs = [], notes = [];
  for (const item of items) {
    if (!item.str.trim()) continue;
    const [a,b,c,d,x,y] = pdfjs.Util.transform(viewport.transform, item.transform);
    const size = Math.hypot(c,d);
    if (!size) continue;
    const font = sheet.commonObjs.has(item.fontName) && sheet.commonObjs.get(item.fontName);
    const style = styles[item.fontName];
    const text = item.str.trim(), name = font?.name || "";
    const width = item.width * viewport.scale * sheet.userUnit;
    // A rotated margin label has a vertical extent, not a page-wide horizontal exclusion zone.
    if (!width || a <= 0 || Math.abs(b) > size * .05 || style.vertical) {
      if (readable.test(text) && !identifier.test(text) && !mathToken.test(text)) {
        const dx = width * a / size, dy = width * b / size;
        notes.push({text, lines:[{x:Math.min(x,x+dx,x+c), end:Math.max(x,x+dx,x+c),
          top:Math.min(y,y+dy,y+d), height:Math.max(size,Math.abs(dy)), below:true}]});
      }
      continue;
    }
    const italic = font?.italic || /italic|ital\b/i.test(name);
    runs.push({
      x, y, size, end: x + width,
      text, bold: font?.bold, italic,
      serif: style.fontFamily === "serif",
      keep: /math|symbol|dingbats|cmmi|cmsy|cmex|msam|msbm|txsys/i.test(name) &&
          !/[a-z]{3,}\s+[a-z]{3,}/i.test(text) && !/^[A-Z][a-z]{4,}$/.test(text) ||
        (/cm(?:r|bx)\d/i.test(name) && !prose.test(text)) ||
        (mathToken.test(text) && !prose.test(text)) ||
        (italic && /^(?:[a-z]|th|Q\d+\.?)$/.test(text)),
    });
  }

  // Stop at a formula or a script, without discarding the prose on either side.
  for (const run of runs) {
    if (!/^[a-z]+$/i.test(run.text)) continue;
    // Text subscripts such as F_target use the regular body font in some TeX PDFs.
    const base = runs.find(other => run.size < other.size * .84 && Math.abs(run.x - other.end) < other.size * .25 &&
      Math.abs(run.y - other.y) > other.size * .1 && Math.abs(run.y - other.y) < other.size * .7);
    if (base) {
      run.keep = true;
      if (base.italic && /^[A-Z]$/.test(base.text)) base.keep = true;
    }
  }
  runs.sort((a,b) => a.y - b.y);
  const lines = [];
  for (let i = 0; i < runs.length;) {
    const first = runs[i++], row = [first];
    while (i < runs.length && runs[i].y - first.y < first.size * .15) row.push(runs[i++]);
    let line, previous;
    for (const [index, run] of row.sort((a,b) => a.x - b.x).entries()) {
      const gap = previous ? run.x - previous.end : Infinity;
      const gutter = previous && previous.end < viewport.width/2 && run.x > viewport.width/2;
      const adjacent = gap < run.size * (gutter ? 1.1 : 1.65);
      const next = row[index+1];
      // A named function can be typeset in body text between the math operator and parenthesis.
      if (/^[A-Za-z]+$/.test(run.text) && previous?.keep && adjacent && next?.keep &&
          (/=$/.test(previous.text) || (next.text.startsWith("(") && next.x - run.end < run.size * .15))) {
        run.keep = true;
      }
      const script = line && adjacent && gap > run.size * .15 && runs.some(s =>
        s.x >= line.end - 1 && s.end <= run.x + 1 && Math.abs(s.y - run.y) < run.size * .7 &&
        Math.abs(s.y - run.y) > run.size * .15);
      const split = !line || !adjacent || run.keep || script || Math.abs(run.size - line.size) > line.size * .2;
      if (split && line && gap < line.size * 1.15) line.after = true;
      previous = run;
      if (run.keep) { line = null; continue; }
      if (split) {
        line = {...run, before: adjacent};
        lines.push(line);
      } else {
        line.text += (gap > line.size * .12 ? " " : "") + run.text;
        line.end = Math.max(line.end, run.end);
      }
    }
  }

  const spans = [];
  for (const line of lines) {
    const {text, x, y, size, end} = line;
    if (!readable.test(text) || identifier.test(text) || operator.test(text)) continue;
    if (mathToken.test(text) && !/[\p{Script=Latin}\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}]/u.test(text)) continue;
    // Never erase a raised/lowered glyph, even if its PDF bounding box touches the body text.
    line.below = runs.some(run => run.x < end - 1 && run.end > x + 1 &&
      Math.abs(run.y - y) < size * .7 && (run.keep || Math.abs(run.y - y) > size * .2) &&
      !(run.y > y + size * .27 && /^[\x00-\x1f]+$/.test(run.text)));
    const parts = proseSpans(line, printed, blank);
    if (parts.length) spans.push(...parts);
    else if (/[a-z]{3,}/i.test(text) && !/^\S*(?:[@_]|:\/\/)\S*$/.test(text)) {
      notes.push({text, lines:[{...line, top:y-size*.86, height:size*1.13, below:true}]});
    }
  }
  const blocks = [];
  const singleColumn = spans.some(line => line.end - line.x > viewport.width * .6 && line.size < viewport.width * .022);
  for (const line of spans) {
    const {text, x, y, size} = line;
    line.tight = spans.some(other => other.x < line.end && other.end > x &&
      Math.abs(other.y - y) > size * .7 && Math.abs(other.y - y) < size * 1.3);
    const previous = blocks.findLast(block => {
      const last = block.lines.at(-1);
      if (line.below || last.below || line.before || last.after) return false;
      const indent = last.x - x;
      const sameColumn = singleColumn || (x > viewport.width / 2) === (last.x > viewport.width / 2);
      const hyphenated = /[a-z]-$/.test(last.text) && /^[a-z]/.test(text) && x < last.end &&
        (line.end > last.x || (sameColumn && last.before));
      return (hyphenated || (indent > -size * .65 && indent < size * 2.3)) &&
        y - last.y > size * .9 && y - last.y < size * 1.65 &&
        !/^(?:[•●]|\d+[.)]\s)/.test(text) && !/^[A-Z]\.\s/.test(last.text) &&
        Math.abs(size - last.size) < size * .06 && last.bold === line.bold &&
        (hyphenated || block.text.length + text.length < 900);
    });
    if (previous) {
      previous.lines.push(line);
      previous.text += "\n" + text;
    } else blocks.push({text, lines:[line]});
  }
  return {blocks:blocks.concat(notes), hasText:items.length > 0};
}

// Use free space up to the column edge, stopping before ink from a formula or neighboring cell.
function rightEdge(line, limit, printed) {
  const start = Math.ceil(line.end) + 1;
  const width = Math.floor(Math.min(limit, printed.canvas.width) - start);
  if (line.after || width <= 0) return line.end;
  const pixels = printed.getImageData(start, line.top, width, line.height).data;
  for (let x = 0; x < width; x++) {
    for (let i = x * 4; i < pixels.length; i += width * 4) {
      if (pixels[i] + pixels[i+1] + pixels[i+2] < 705) {
        return Math.max(line.end, start + x - line.size * .3);
      }
    }
  }
  return start + width;
}

// Wrap at natural glyph advances. Shorter translations use fewer, more widely spaced rows.
function fitLines(ctx, lines, translated, family, weight) {
  // A trailing syllable just after an equation belongs to the word on the next line.
  if (lines.length > 1 && lines[0].before && /^[a-z]+-$/.test(lines[0].text)) lines = lines.slice(1);
  const first = lines[0], last = lines.at(-1), span = last.y - first.y;
  const copy = translated.replace(/(\p{Script=Han}),(?=\S)/gu, "$1，")
    .replace(/(\p{Script=Han})(?=[A-Za-z0-9])|([A-Za-z0-9])(?=\p{Script=Han})/gu, "$1$2\u2009");
  const tokens = copy.match(/[（(《“‘\[]*(?:[\p{Script=Latin}\d]+(?:[-'./:][\p{Script=Latin}\d]+)*|.)[，。；：！？、）】》”’.,;:!?)\]]*/gu) || [];
  const tight = lines.length <= 2 && (first.tight || last.tight);
  for (const factor of tight ? [.88, .84] : [1, .94, .88, .84]) {
    const size = first.size * factor;
    ctx.font = (first.italic ? "italic " : "") + weight + " " + size + "px " + family;
    const widths = tokens.map(word => ctx.measureText(word).width);
    const minLeading = size * 1.32;
    // A smaller font frees vertical space inside the original ink box. Use it for leading.
    const headroom = first.before ? 0 : (first.size - size) * .8;
    const maxRows = Math.min(lines.length, 1 + Math.floor((span + headroom) / minLeading));
    const preferred = Math.min(maxRows, 1 + Math.round(span / (size * 1.62)));
    for (let count = preferred; count <= maxRows; count++) {
      const lift = Math.max(0, (count - 1) * minLeading - span);
      const spare = Math.max(0, span - (count - 1) * minLeading);
      const inset = first.tight && !first.before ? Math.min(spare, size * .18) : 0;
      const spaceY = span + lift - inset - (last.after ? 0 : Math.min(spare - inset, size * .25));
      const leading = count > 1 ? Math.min(spaceY / (count-1), size * 1.8) : 0;
      // Keep the text preceding an inline equation on the equation's baseline.
      const startY = last.after && !first.before ? last.y - (count-1) * leading : first.y + inset - lift;
      const slots = Array.from({length: count}, (_, i) => {
        const y = startY + i * leading;
        const region = lines.filter(line => Math.abs(line.y - y) < first.size);
        const x = Math.max(...region.map(line => line.x));
        return {x, y, width:Math.min(...region.map(line => line.right)) - x};
      });
      let remaining = widths.reduce((sum,v) => sum + v, 0);
      let space = slots.reduce((sum,slot) => sum + slot.width, 0);
      const rows = [];
      let index = 0;
      for (const slot of slots) {
        if (index === tokens.length) break;
        const target = Math.min(slot.width, remaining * slot.width / space * 1.05);
        let used = 0;
        const start = index;
        while (index < tokens.length && used + widths[index] <= slot.width) {
          if (used && used + widths[index]/2 > target && remaining-used <= space-slot.width) break;
          used += widths[index++];
        }
        const text = tokens.slice(start,index).join("").trim();
        if (!text || ctx.measureText(text).width > slot.width) { index = start; break; }
        rows.push({...slot, text});
        remaining -= used;
        space -= slot.width;
      }
      if (index === tokens.length && rows.length) {
        return {rows, size};
      }
    }
  }
}

// PDF.js records three corners of each image, normalized to the viewport. Repeated
// images (masks and layers in diagrams) should only be recognized once.
function imageRegions(coords, width, height) {
  const areas = [];
  for (let i = 0; i < coords.length; i += 6) {
    const [ax,ay,bx,by,cx,cy] = coords.subarray(i,i+6);
    const x = Math.max(0, Math.floor(Math.min(ax,bx,cx,bx+cx-ax) * width));
    const y = Math.max(0, Math.floor(Math.min(ay,by,cy,by+cy-ay) * height));
    const right = Math.min(width, Math.ceil(Math.max(ax,bx,cx,bx+cx-ax) * width));
    const bottom = Math.min(height, Math.ceil(Math.max(ay,by,cy,by+cy-ay) * height));
    if (right-x < 60 || bottom-y < 24) continue;
    if (areas.some(a => x >= a.x && y >= a.y && right <= a.x+a.width && bottom <= a.y+a.height)) continue;
    areas.push({x,y,width:right-x,height:bottom-y});
  }
  return areas;
}

async function recognizeImages(ctx, areas, signal) {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./pdf-ocr-worker.js", import.meta.url));
  let stop;
  try {
    return await new Promise((resolve, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener("abort", stop, {once:true});
      worker.onerror = reject;
      worker.onmessage = ({data}) => data.error ? reject(new Error(data.error)) : resolve(data.blocks);
      const crops = areas.map(area => {
        const {x,y,width,height} = area;
        const rgba = ctx.getImageData(x,y,width,height).data;
        const pixels = new Uint8Array(width * height);
        for (let i=0; i<pixels.length; i++) {
          pixels[i] = (rgba[4*i]*77 + rgba[4*i+1]*150 + rgba[4*i+2]*29) >> 8;
        }
        return {...area, pixels};
      });
      worker.postMessage(crops, crops.map(c => c.pixels.buffer));
    });
  } finally {
    signal.removeEventListener("abort", stop);
    worker.terminate();
  }
}

export async function pdfTranslationPage(sheet, pdfjs, content, signal) {
  const bounds = sheet.getViewport({scale:1});
  const viewport = sheet.getViewport({scale:2400 / Math.max(bounds.width, bounds.height)});
  const page = el("div", undefined, "pdf-translation-page");
  const original = el("canvas"), background = el("canvas"), patches = el("canvas");
  const overlay = document.createElementNS(svgNS, "svg");
  const width = Math.ceil(viewport.width), height = Math.ceil(viewport.height);
  for (const canvas of [original, background, patches]) {
    canvas.width = width;
    canvas.height = height;
  }
  overlay.setAttribute("viewBox", "0 0 " + width + " " + height);
  original.setAttribute("aria-label", "原始 PDF 第 " + sheet.pageNumber + " 页");
  patches.setAttribute("aria-hidden", "true");
  page.append(original, patches, overlay);
  content.append(page);

  async function draw(canvas, operationsFilter) {
    signal.throwIfAborted();
    const job = sheet.render({canvas, viewport, operationsFilter, recordImages:canvas === original});
    const cancel = () => job.cancel();
    signal.addEventListener("abort", cancel, {once:true});
    try { await job.promise; }
    finally { signal.removeEventListener("abort", cancel); }
  }
  const printed = original.getContext("2d", {willReadFrequently:true});
  const blank = background.getContext("2d", {willReadFrequently:true});
  await draw(original);
  const areas = imageRegions(sheet.imageCoordinates || [], width, height);
  const data = await sheet.getTextContent();

  // Repaint only translated line rectangles from the same page with text operators omitted.
  // This retains shaded paper, images, vector rules and the original glyphs everywhere else.
  const {OPS} = pdfjs;
  const textOps = new Set([OPS.showText, OPS.showSpacedText, OPS.nextLineShowText, OPS.nextLineSetSpacingShowText]);
  if (data.items.length) await draw(background, (i, list) => !textOps.has(list.fnArray[i]));
  const {blocks,hasText} = proseBlocks(sheet, viewport, data, pdfjs, printed, blank);
  if (!hasText) {
    areas.splice(0,areas.length,{x:0,y:0,width,height,scan:true});
  }
  const scan = areas.length ? () => recognizeImages(hasText ? blank : printed, areas, signal) : null;
  const ctx = patches.getContext("2d");
  const occupied = [];
  function place(block, translated) {
    const first = block.lines[0];
    if (first.below || !translated.trim()) return false;
    const centered = block.lines.length === 1 && !first.before && !first.after &&
      (first.bold || first.end - first.x < width * .6 || first.size > width * .025) &&
      Math.abs(first.x + first.end - width) < first.size * 1.5;
    const edge = Math.max(...block.lines.map(line => line.end));
    for (const line of block.lines) {
      const short = block.lines.length === 1 && !centered && line.end - line.x < 12 * line.size;
      line.right = rightEdge(line, short ? edge + 3 * line.size : edge, printed);
    }
    const family = first.serif ? '"Noto Serif SC", "Songti SC", STSong, SimSun, serif' : '"Segoe UI", "Microsoft YaHei", sans-serif';
    const weight = first.bold ? 700 : 400;
    const fitted = fitLines(ctx, block.lines, translated, family, weight);
    if (!fitted) return false;
    const group = document.createElementNS(svgNS, "g");
    group.setAttribute("font-family", family);
    group.setAttribute("font-weight", weight);
    group.setAttribute("font-size", fitted.size);
    if (first.italic) group.setAttribute("font-style", "italic");
    const title = document.createElementNS(svgNS, "title");
    title.textContent = block.text;
    group.append(title);
    for (const {text, x, y} of fitted.rows) {
      const node = document.createElementNS(svgNS, "text");
      node.setAttribute("fill", first.color);
      node.setAttribute("x", centered ? (first.x + first.end)/2 : x);
      if (centered) node.setAttribute("text-anchor", "middle");
      node.setAttribute("y", y - first.size * .02);
      node.textContent = text;
      group.append(node);
    }
    // Resolve spacing across neighboring paragraphs using the fonts actually selected by the browser.
    // Allow for the built-in leading at the top and bottom of each SVG text box.
    overlay.append(group);
    const rows = [];
    for (const node of group.querySelectorAll("text")) {
      const {x, y, width:w, height:h} = node.getBBox();
      let top = y + h * .05, bottom = y + h * .95;
      const conflicts = other => x < other.right && other.left < x + w &&
        top < other.bottom && other.top < bottom;
      for (const other of occupied.concat(rows)) {
        if (!conflicts(other)) continue;
        const shift = other.bottom - top;
        top += shift;
        bottom += shift;
      }
      const offset = top - (y + h * .05);
      if (offset > fitted.size * .12) {
        group.remove();
        return false;
      }
      if (offset > 0) node.setAttribute("y", Number(node.getAttribute("y")) + offset);
      rows.push({left:x, right:x+w, top, bottom});
    }
    occupied.push(...rows);
    for (const line of block.lines) {
      const x = Math.floor(line.x) - 1, y = line.top;
      const w = Math.ceil(line.end) + 1 - x, h = line.height;
      if (block.image) {
        ctx.fillStyle = "white";
        const margin = Math.ceil(line.size * .08);
        ctx.fillRect(x-margin,y-margin,w+2*margin,h+2*margin);
      } else ctx.drawImage(background, x,y,w,h, x,y,w,h);
    }
    return true;
  }
  // Give text that cannot safely be painted over a translation at its original location.
  function annotate(block, translation) {
    const mark = document.createElementNS(svgNS, "g");
    mark.setAttribute("class", "pdf-annotation");
    mark.setAttribute("role", "button");
    mark.setAttribute("tabindex", "0");
    mark.setAttribute("aria-label", block.text + " · " + translation);
    for (const line of block.lines) {
      const rect = document.createElementNS(svgNS, "rect");
      rect.setAttribute("x", line.x);
      rect.setAttribute("y", line.top);
      rect.setAttribute("width", Math.max(1, line.end-line.x));
      rect.setAttribute("height", line.height);
      const bar = document.createElementNS(svgNS, "path");
      bar.setAttribute("d", "M" + line.x + " " + (line.top+line.height) + "H" + line.end);
      mark.append(rect, bar);
    }
    const note = el("div", translation, "pdf-note");
    function show() {
      if (note.isConnected) { note.remove(); return; }
      page.querySelector(".pdf-note")?.remove();
      const anchor = mark.getBoundingClientRect(), box = page.getBoundingClientRect();
      const view = content.getBoundingClientRect();
      note.style.maxWidth = Math.min(340, content.clientWidth - 24) + "px";
      page.append(note);
      note.style.left = Math.max(view.left + 8, Math.min(anchor.left, view.left + content.clientWidth - note.offsetWidth - 8)) - box.left + "px";
      const top = anchor.bottom + 4 + note.offsetHeight > view.bottom ? anchor.top - 4 - note.offsetHeight : anchor.bottom + 4;
      note.style.top = Math.max(view.top, top) - box.top + "px";
    }
    mark.onclick = show;
    mark.onblur = () => note.remove();
    mark.onkeydown = event => {
      if (event.key === "Escape") note.remove();
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); show(); }
    };
    overlay.append(mark);
  }
  return {blocks, hasText, place, annotate, scan};
}
