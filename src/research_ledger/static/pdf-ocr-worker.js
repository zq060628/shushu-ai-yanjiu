// All inputs are grayscale crops of the current PDF page. Only the bundled English model is loaded.
importScripts("./vendor/tesseract/tesseract-core.asm.js");

function readLines(tsv, area) {
  const rows = [];
  for (const entry of tsv.split("\n")) {
    const fields = entry.split("\t");
    if (fields[0] !== "5" || !fields[11]?.trim()) continue;
    const [x, y, width, height, confidence] = fields.slice(6,11).map(Number);
    const key = fields.slice(2,5).join(".");
    const last = rows.at(-1)?.words.at(-1);
    if (rows.at(-1)?.key !== key || x - last.x - last.width > 2 * height) rows.push({key, words:[]});
    rows.at(-1).words.push({x, y, width, height, confidence, text:fields[11].trim()});
  }
  const blocks = [];
  for (const {key,words} of rows) {
    const valid = words.filter(word => word.confidence >= 65 && (area.scan || /[A-Za-z0-9]/.test(word.text)));
    const text = valid.map(word => word.text).join(" ");
    if (!/[A-Za-z]{3}/.test(text) || /^(?:https?:|www\.|\S+@)/i.test(text)) continue;
    if (!area.scan && (!/[a-z]{2}/.test(text) || /^[a-z]{1,3}$/.test(text) || /^[A-Z][a-z]+[A-Z]+[!.]?$/.test(text))) continue;
    const x = Math.min(...valid.map(word => word.x));
    const end = Math.max(...valid.map(word => word.x + word.width));
    const top = Math.min(...valid.map(word => word.y));
    const height = Math.max(...valid.map(word => word.y + word.height)) - top;
    // Never paint over a figure, an uncertain word, or a line containing mathematical notation.
    const below = !area.scan || valid.length !== words.length || valid.some(word => word.confidence < 80) ||
      !/^[\p{L}\s\d.,:;!?'"‘’“”()-]+$/u.test(text) || !/[a-z]{3}/.test(text);
    const line = {text, x:area.x + x, end:area.x + end, top:area.y + top, height,
      y:area.y + top + height * .86, size:height * 1.12, color:"#1a1c1f", below};
    const paragraph = key.slice(0, key.lastIndexOf("."));
    const previous = blocks.at(-1);
    if (area.scan && previous?.paragraph === paragraph && previous.lines[0].below === below &&
        previous.text.length + text.length < 900 && line.top >= previous.lines.at(-1).top + previous.lines.at(-1).height) {
      previous.lines.push(line);
      previous.text += "\n" + text;
    } else blocks.push({text, lines:[line], paragraph, image:true});
  }
  return blocks;
}

self.onmessage = async ({data:areas}) => {
  try {
    const engine = TesseractCoreASM();
    const response = await fetch("./vendor/tesseract/eng.traineddata.gz");
    const model = await new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
    await new Promise(resolve => engine.then(() => resolve()));
    engine.FS.writeFile("/eng.traineddata", new Uint8Array(model));
    const api = new engine.TessBaseAPI();
    if (api.Init("/", "eng", 1)) throw new Error("无法加载英文识别模型");
    const blocks = [];
    for (const area of areas) {
      const {width, height, pixels} = area;
      const ptr = engine._malloc(width * height);
      engine.HEAPU8.set(pixels, ptr);
      api.SetPageSegMode(area.scan ? 3 : 11);
      api.SetImage(ptr, width, height, 1, width);
      api.SetSourceResolution(210);
      blocks.push(...readLines(api.GetTSVText(0), area));
      api.Clear();
      engine._free(ptr);
    }
    self.postMessage({blocks});
  } catch (error) {
    self.postMessage({error:error.message});
  }
};
