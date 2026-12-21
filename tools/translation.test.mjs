import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_TRANSLATION_MODEL,
  TRANSLATION_PROMPT_VERSION,
  TRANSLATION_SYSTEM_PROMPT,
  buildNvidiaBody,
  buildUserMessage,
  chunkBlocks,
  findSavedTranslation,
  parseTranslatedBlocks,
  parseRetryAfter,
  saveTranslation,
  shouldRetryStatus,
  sourceHash,
  translationDir,
  translationKey,
  validateTranslation,
  scriptProblem,
} from "./translation.mjs";

test("centralized prompt is the Arabic literary prompt", () => {
  assert.match(TRANSLATION_SYSTEM_PROMPT, /مترجم أدبي محترف/);
  assert.match(TRANSLATION_SYSTEM_PROMPT, /النص الإنجليزي المرفق هو المرجع للمعنى/);
  assert.equal(TRANSLATION_PROMPT_VERSION, "ar-v3");
  assert.equal(DEFAULT_TRANSLATION_MODEL, "qwen/qwen4-35b-a3b");
  // Arabic punctuation and dialogue marks are spelled out, and metadata must not be echoed.
  assert.match(TRANSLATION_SYSTEM_PROMPT, /«»/);
  assert.match(TRANSLATION_SYSTEM_PROMPT, /لا تكرر اسم الرواية أو عنوان الفصل/);
});

test("NVIDIA body uses the documented non-reasoning request shape", () => {
  const body = buildNvidiaBody({
    messages: [{ role: "system", content: "s" }, { role: "user", content: "u" }],
  });
  assert.equal(body.model, DEFAULT_TRANSLATION_MODEL);
  assert.equal(body.temperature, 0.3);
  assert.equal(body.max_tokens, 16384);
  assert.equal(body.reasoning_effort, "none");
  assert.equal(body.stream, false);
  assert.equal(body.chat_template_kwargs, undefined);

  const fallback = buildNvidiaBody({ messages: [], fallbackNoReasoning: true });
  assert.equal(fallback.reasoning_effort, undefined);
  assert.deepEqual(fallback.chat_template_kwargs, { enable_thinking: false });
});

test("user message carries metadata and clearly brackets the source", () => {
  const message = buildUserMessage({
    novelTitle: "Shadow Slave",
    chapterTitle: "Chapter 1",
    sourceText: "A frail young man sat on a bench.",
  });
  assert.match(message, /^Translate the English source below into Arabic/m);
  assert.match(message, /<metadata>[^\n]*never output[^\n]*\nNovel: Shadow Slave\nChapter: Chapter 1\n<\/metadata>/);
  assert.match(message, /<source_to_translate>\nA frail young man sat on a bench\.\n<\/source_to_translate>/);
  assert.match(message, /Return only the complete Arabic translation/);

  const noMeta = buildUserMessage({ sourceText: "Hello." });
  assert.doesNotMatch(noMeta, /<metadata>/);
  assert.doesNotMatch(noMeta, /Chapter:/);

  const segment = buildUserMessage({ sourceText: "Hello.", segment: 2, totalSegments: 3 });
  assert.match(segment, /Segment: 2 of 3/);
});

test("echoed metadata lines are dropped, real headings are kept", () => {
  const echoed = parseTranslatedBlocks("**الرواية: العبد الظلّي**\n**الفصل: الفصل 1**\n\nكان شابٌ يجلس.\n\nلكنه قرر.", [{ type: "paragraph" }, { type: "paragraph" }]);
  assert.deepEqual(echoed.map((b) => b.text), ["كان شابٌ يجلس.", "لكنه قرر."]);
  const heading = parseTranslatedBlocks("الفصل 1: يبدأ الكابوس\n\nنص.", [{ type: "heading" }, { type: "paragraph" }]);
  assert.deepEqual(heading.map((b) => b.text), ["الفصل 1: يبدأ الكابوس", "نص."]);
});

test("script check catches untranslated English and CJK, allows system windows", () => {
  assert.equal(scriptProblem("حدّق ساني في الرون العائم أمام عينيه طويلاً. «لا بد أنك تمزح»، تمتم بصوت خافت. [Rank: Dormant]"), "");
  assert.equal(scriptProblem("stared at the rune floating in front of his eyes. لم تلق نيفيس نظرة عليه، thought bitterly. هي على حق."), "latin");
  assert.equal(scriptProblem("噩梦 لم يبدأ حتى"), "cjk");
});

test("chunking stays ordered and respects paragraph boundaries", () => {
  const blocks = [
    { type: "paragraph", text: "First paragraph. ".repeat(50) },
    { type: "scene", text: "" },
    { type: "system", text: "[The Nightmare Spell has awakened.]" },
    { type: "paragraph", text: "Last paragraph. ".repeat(50) },
  ];
  const chunks = chunkBlocks(blocks, 1400);
  assert.ok(chunks.length > 1);
  assert.deepEqual(chunks.flat().map((block) => block.text), blocks.map((block) => block.text));
  for (const chunk of chunks) {
    assert.ok(chunk.length > 0);
  }
});

test("an oversized paragraph is split only at sentence boundaries", () => {
  const text = Array.from({ length: 80 }, (_, i) => `Sentence number ${i} is here.`).join(" ");
  const chunks = chunkBlocks([{ type: "paragraph", text }], 1200);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks.flat()) {
    assert.ok(chunk.text.endsWith("."));
    assert.ok(chunk.text.length <= 1200);
  }
});

test("translated block parsing keeps system windows and scene breaks", () => {
  const source = [
    { type: "paragraph", text: "One." },
    { type: "system", text: "[System notice.]" },
    { type: "scene", text: "" },
    { type: "paragraph", text: "Two." },
  ];
  const blocks = parseTranslatedBlocks("واحد.\n\n[إشعار النظام.]\n\n***\n\nاثنان.", source);
  assert.deepEqual(blocks.map((block) => block.type), ["paragraph", "system", "scene", "paragraph"]);
  assert.equal(blocks[2].text, "");
});

test("truncated or empty provider output is rejected", () => {
  assert.equal(validateTranslation({ text: "", finishReason: "stop" }).ok, false);
  assert.equal(validateTranslation({ text: "نص", finishReason: "length" }).code, "TRANSLATION_TRUNCATED");
  assert.equal(validateTranslation({ text: "نص قصير", sourceChars: 1000 }).code, "TRANSLATION_INCOMPLETE");
  const longSource = "Hello world ".repeat(30);
  assert.equal(validateTranslation({ text: longSource, sourceText: longSource, sourceChars: longSource.length }).code, "TRANSLATION_UNCHANGED");
  assert.equal(validateTranslation({ text: "ترجمة عربية كاملة وناجحة.", finishReason: "stop", sourceChars: 30 }).ok, true);
});

test("translation cache is source- and configuration-specific", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "abyss-translation-test-"));
  try {
    const key = translationKey("novel", "novelphoenix", "shadow-slave", "1");
    const criteria = {
      sourceHash: sourceHash([{ type: "paragraph", text: "First source." }]),
      targetLang: "ar",
      model: DEFAULT_TRANSLATION_MODEL,
      promptVersion: TRANSLATION_PROMPT_VERSION,
    };
    const saved = await saveTranslation(root, key, {
      status: "complete", targetLang: "ar", model: criteria.model,
      promptVersion: criteria.promptVersion, sourceHash: criteria.sourceHash,
      createdAt: 1, blocks: [{ type: "paragraph", text: "الترجمة الأولى." }],
    });
    assert.ok(saved.id);
    assert.equal((await findSavedTranslation(root, key, criteria)).blocks[0].text, "الترجمة الأولى.");

    const changed = { ...criteria, sourceHash: sourceHash([{ type: "paragraph", text: "Changed source." }]) };
    assert.equal(await findSavedTranslation(root, key, changed), null);

    const replacement = await saveTranslation(root, key, {
      status: "complete", targetLang: "ar", model: criteria.model,
      promptVersion: criteria.promptVersion, sourceHash: criteria.sourceHash,
      createdAt: 2, blocks: [{ type: "paragraph", text: "الترجمة الثانية." }],
    });
    assert.equal((await findSavedTranslation(root, key, criteria)).blocks[0].text, "الترجمة الثانية.");
    assert.ok(replacement.id);
    assert.ok((await readdir(translationDir(root, key))).length >= 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("retry classification and Retry-After parsing", () => {
  assert.equal(shouldRetryStatus(429), true);
  assert.equal(shouldRetryStatus(503), true);
  assert.equal(shouldRetryStatus(401), false);
  assert.equal(parseRetryAfter("2"), 2000);
  assert.ok(parseRetryAfter(new Date(Date.now() + 3000).toUTCString()) > 0);
});
