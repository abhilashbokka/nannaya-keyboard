// Page glue: loads the precomputed vocabulary, wires the text box to the
// engine, and draws the strip, the Telugu line, the style panel and the
// word inspector. All logic that decides a suggestion lives in engine.js.

import { Engine, HABIT_LABEL } from "./engine.js";

const engine = new Engine();
const $ = (id) => document.getElementById(id);
const compose = $("compose"), strip = $("strip"), teluguLine = $("telugu");

const WORD = /[A-Za-z']+/;
const TOKENS = /[A-Za-z']+|[^A-Za-z']+/g;

// Two writers saying the same thing in two spelling styles. Typed out letter
// by letter so a reader without Telugu can watch the keyboard adapt.
const EXAMPLES = {
  a: "meeru endhuku raledhu nenu chala sepu wait chesanu ",
  b: "miru enduku raledu nenu chala sepu wait chesanu ",
};

const STORE = "nannaya-keyboard-profile-v1";
let keys = 0;            // keystrokes and taps spent
let learned = 0;         // finished words already counted into the profile
let borrowed = false;    // true while an example writer is typing: nothing is saved
let selected = null;     // word shown in the inspector
let typing = null;       // running example animation

// ------------------------------------------------------------ vocabulary

const shards = new Map();   // letter -> promise

// The published site carries the vocabulary packed (gzip, then masked) as
// .bin files; a development checkout has the plain .json next to this file.
const MASK = [0x4e, 0x61, 0x6e, 0x6e, 0x61, 0x79, 0x61, 0x2d, 0x6b, 0x62];

async function loadRows(name) {
  const packed = await fetch(`data/${name}.bin`).catch(() => null);
  if (packed && packed.ok) {
    const bytes = new Uint8Array(await packed.arrayBuffer());
    for (let i = 0; i < bytes.length; i++) bytes[i] ^= MASK[i % MASK.length];
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    return JSON.parse(await new Response(stream).text());
  }
  const plain = await fetch(`data/${name}.json`);
  return plain.ok ? plain.json() : [];
}

function ensureShard(letter) {
  letter = letter >= "a" && letter <= "z" ? letter : "_";
  if (!shards.has(letter)) {
    shards.set(letter, loadRows(`shard_${letter}`)
      .then((rows) => engine.add(rows))
      .catch(() => {}));
  }
  return shards.get(letter);
}

async function boot() {
  try {
    const rows = await loadRows("core");
    if (!rows.length) throw new Error("empty vocabulary");
    engine.add(rows);
    restoreProfile();
    $("status").textContent = `${rows.length.toLocaleString()} most common spellings ready; the rest load as you type.`;
    compose.disabled = false;
    compose.focus();
    render();
    // ?writer=a or ?writer=b starts that example, for links and screenshots
    const writer = new URLSearchParams(location.search).get("writer");
    document.querySelector(`[data-example="${writer}"]`)?.click();
  } catch (err) {
    $("status").textContent = "Could not load the vocabulary. Reload the page to try again.";
  }
}

// ------------------------------------------------------------------ text

// The text split around the caret: finished words, the word being typed,
// and the word before it.
function state() {
  const caret = compose.selectionStart ?? compose.value.length;
  const before = compose.value.slice(0, caret);
  const prefix = (before.match(/[A-Za-z']+$/) || [""])[0];
  const head = before.slice(0, before.length - prefix.length);
  const finished = head.match(/[A-Za-z']+/g) || [];
  return { caret, before, prefix, head, finished, previous: finished[finished.length - 1] || "" };
}

function replaceCurrent(text, { dropPrevious = false } = {}) {
  const s = state();
  let head = s.head;
  if (dropPrevious) head = head.replace(/[A-Za-z']+([^A-Za-z']*)$/, "");
  const after = compose.value.slice(s.caret);
  const insert = text + (dropPrevious || !/^\s/.test(after) ? " " : "");
  compose.value = head + insert + after;
  const caret = (head + insert).length;
  compose.setSelectionRange(caret, caret);
  keys += 1;
  compose.focus();
  render();
}

// --------------------------------------------------------------- drawing

// What you type is learned once, when you finish the word, and kept in this
// browser's local storage so the keyboard still knows you next visit.
// Deleting text does not unlearn; "Forget my spelling" does.
function learnNew(finished) {
  if (finished.length > learned && $("opt-style").checked) {
    finished.slice(learned).forEach((w) => engine.learn(w));
    if (!borrowed) {
      try { localStorage.setItem(STORE, JSON.stringify(engine.exportProfile())); } catch {}
    }
  }
  learned = finished.length;
}

function restoreProfile() {
  try { engine.importProfile(JSON.parse(localStorage.getItem(STORE) || "null")); }
  catch { engine.resetProfile(); }
}

function popularForm(entry) {
  const forms = engine.variants(entry.word);
  return forms.length ? forms[0].word : entry.word;
}

function slotButton(entry, why, onPick, index, extraClass = "") {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "slot " + extraClass;
  b.setAttribute("role", "option");
  b.dataset.index = index;
  const showScript = entry.tag !== "e" || $("opt-english").checked;
  b.innerHTML = `<span class="why"></span><span class="roman"></span><span class="script" lang="te"></span>`;
  b.children[0].textContent = why;
  b.children[1].textContent = entry.word;
  b.children[2].textContent = showScript ? entry.identity : "English";
  b.addEventListener("mousedown", (e) => e.preventDefault());   // keep the caret
  b.addEventListener("click", onPick);
  return b;
}

function drawStrip(s) {
  strip.replaceChildren();
  const slots = [];
  if (s.prefix === "" && s.previous) {
    const fix = engine.correction(s.previous);
    if (fix) {
      slots.push(slotButton(fix, "did you mean", () => replaceCurrent(fix.word, { dropPrevious: true }), 0, "fix"));
    }
  }
  for (const entry of engine.suggest(s.prefix, s.previous, 3 - slots.length)) {
    let why = "";
    if (s.prefix === "") why = "next word";
    else if (entry.licensed && engine.styleFit(entry) > 1 && popularForm(entry) !== entry.word) why = "your spelling";
    slots.push(slotButton(entry, why, () => replaceCurrent(entry.word), slots.length));
  }
  while (slots.length < 3) {
    const pad = document.createElement("div");
    pad.className = "slot empty";
    slots.push(pad);
  }
  strip.append(...slots);
}

function drawTelugu() {
  teluguLine.replaceChildren();
  const s = state();
  const tokens = compose.value.match(TOKENS) || [];
  const english = $("opt-english").checked;
  for (const token of tokens) {
    if (!WORD.test(token)) {
      teluguLine.append(token.replace(/\n/g, " "));
      continue;
    }
    const t = engine.toTelugu(token);
    const span = document.createElement("span");
    span.tabIndex = 0;
    span.dataset.word = token.toLowerCase();
    if (t.tag === "e" && !english) {
      span.className = "word latin";
      span.lang = "en";
      span.textContent = token;
    } else {
      span.className = "word" + (t.source === "rules" ? " guess" : "");
      span.textContent = t.text;
    }
    if (engine.correction(token)) span.classList.add("slip");
    if (selected === span.dataset.word) span.classList.add("selected");
    teluguLine.append(span);
  }
}

function drawProfile() {
  const box = $("profile");
  box.replaceChildren();
  const codes = Object.keys(engine.profile);
  if (!codes.length) {
    const hint = $("opt-style").checked
      ? "Nothing learned yet. Words like ledu / ledhu or meeru / miru show how you spell."
      : "Style learning is off: suggestions follow the most common spelling.";
    box.innerHTML = `<p class="empty"></p>`;
    box.firstChild.textContent = hint;
  }
  for (const code of codes) {
    const { marked, plain } = engine.profile[code];
    const label = HABIT_LABEL[code];
    const row = document.createElement("div");
    row.className = "habit";
    row.innerHTML = `<span class="glyph" lang="te"></span><span class="words"></span><span class="bar"><i></i></span>`;
    row.children[0].textContent = label.letter;
    row.children[1].innerHTML = `<b>${label.marked}</b> ${marked} · <b>${label.plain}</b> ${plain}`;
    row.querySelector("i").style.width = `${(100 * marked) / (marked + plain)}%`;
    row.title = `You wrote ${label.letter} as "${label.marked}" ${marked} times and as "${label.plain}" ${plain} times`;
    box.append(row);
  }
  $("borrowed-note").textContent = borrowed ? "Showing the example writer; your own is untouched." : "";
  const chars = compose.value.length;
  $("keys").textContent = keys;
  $("chars").textContent = chars;
  $("saved").textContent = chars && keys <= chars ? `${Math.round(100 * (1 - keys / chars))}%` : "0%";
}

function drawInspector() {
  const box = $("inspector");
  if (!selected) return;
  const forms = engine.variants(selected);
  box.replaceChildren();
  if (!forms.length) {
    box.innerHTML = `<p class="empty"></p>`;
    box.firstChild.textContent = `"${selected}" is not in the vocabulary, so its Telugu is a letter-by-letter guess.`;
    return;
  }
  const head = document.createElement("p");
  head.className = "head";
  head.lang = "te";
  head.textContent = engine.toTelugu(selected).text;
  box.append(head);
  const yours = [...forms].sort((a, b) => b.share * b.fit - a.share * a.fit)[0].word;
  for (const form of forms.slice(0, 8)) {
    const row = document.createElement("div");
    row.className = "variant";
    row.innerHTML = `<span class="name"></span><span class="bar"><i></i></span><span class="share"></span>`;
    row.children[0].textContent = form.word;
    if (form.word === yours) row.children[0].classList.add("yours");
    row.querySelector("i").style.width = `${Math.max(1, 100 * form.share)}%`;
    row.children[2].textContent = form.share < 0.01 ? "<1%" : `${Math.round(100 * form.share)}%`;
    box.append(row);
  }
  const note = document.createElement("p");
  note.className = "note";
  note.textContent = forms.length === 1
    ? "Only one spelling of this word passed the three-writer floor."
    : `${forms.length} spellings of one word. The highlighted one is what this keyboard would offer you.`;
  box.append(note);
}

function render() {
  const s = state();
  learnNew(s.finished);
  drawStrip(s);
  drawTelugu();
  drawProfile();
  drawInspector();
  // pull in the rest of the vocabulary for the letters in play, then redraw
  const words = compose.value.toLowerCase().match(/[a-z']+/g) || [];
  const letters = new Set(words.map((w) => w[0]));
  // a slip can stand for a word that starts with another letter
  for (const w of words) {
    const fix = engine.byWord.get(w)?.fix;
    if (fix) letters.add(fix[0]);
  }
  const pending = [...letters].filter((l) => !shards.has(l >= "a" && l <= "z" ? l : "_"));
  if (pending.length) Promise.all(pending.map(ensureShard)).then(render);
}

// ---------------------------------------------------------------- events

compose.addEventListener("beforeinput", (e) => {
  if (typing) return;
  if (e.inputType.startsWith("insert")) keys += (e.data || "\n").length;
  else if (e.inputType.startsWith("delete")) keys += 1;
});
compose.addEventListener("input", render);
compose.addEventListener("click", render);
compose.addEventListener("keyup", (e) => {
  if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") render();
});
compose.addEventListener("keydown", (e) => {
  const slots = [...strip.querySelectorAll("button.slot")];
  if (e.key === "Tab" && !e.shiftKey && slots.length) {
    e.preventDefault();
    slots[0].click();
  } else if (e.altKey && ["Digit1", "Digit2", "Digit3"].includes(e.code)) {
    const slot = slots[Number(e.code.slice(-1)) - 1];
    if (slot) { e.preventDefault(); slot.click(); }
  }
});

function pickWord(target) {
  const span = target.closest(".word");
  if (!span) return;
  selected = span.dataset.word;
  render();
}
teluguLine.addEventListener("click", (e) => pickWord(e.target));
teluguLine.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pickWord(e.target); }
});

$("opt-style").addEventListener("change", () => {
  engine.options.style = $("opt-style").checked;
  render();
});
$("opt-english").addEventListener("change", render);

function clearAll() {
  if (typing) { clearInterval(typing); typing = null; }
  compose.value = "";
  keys = 0;
  learned = 0;
  if (borrowed) { borrowed = false; restoreProfile(); }
  selected = null;
  $("inspector").innerHTML = `<p class="empty">No word selected yet.</p>`;
  render();
}
$("clear").addEventListener("click", () => { clearAll(); compose.focus(); });
$("forget").addEventListener("click", () => {
  try { localStorage.removeItem(STORE); } catch {}
  engine.resetProfile();
  borrowed = false;
  render();
});

$("copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(teluguLine.textContent);
    $("copy").textContent = "Copied";
  } catch {
    $("copy").textContent = "Copy failed";
  }
  setTimeout(() => ($("copy").textContent = "Copy Telugu"), 1500);
});

for (const chip of document.querySelectorAll("[data-example]")) {
  chip.addEventListener("click", () => {
    clearAll();
    borrowed = true;             // the example writer's habits, not yours
    engine.resetProfile();
    const text = EXAMPLES[chip.dataset.example];
    let i = 0;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const step = () => {
      const n = reduce ? text.length : 1;
      compose.value += text.slice(i, i + n);
      i += n;
      keys += n;
      render();
      if (i >= text.length) {
        clearInterval(typing);
        typing = null;
        selected = "raledhu raledu".split(" ").find((w) => text.includes(w)) || null;
        $("status").textContent = "Now type bag or und yourself and watch which spelling is offered.";
        compose.focus();
        render();
      }
    };
    typing = setInterval(step, 45);
  });
}

boot();
