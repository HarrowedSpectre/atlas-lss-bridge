import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundle = buildSync({
	entryPoints: [path.join(root, "src/feedback.ts")],
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const feedback = await import(
	"data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64")
);

test("buildFeedbackIssueUrl: ошибка открывает Issues с меткой bug", () => {
	const url = new URL(
		feedback.buildFeedbackIssueUrl({
			type: "bug",
			title: "Не применяется урон",
			description: "Цель выбрана, но HP не меняется.",
			steps: "1. Бросить атаку\n2. Кликнуть по цели",
			environment: "- LSS → Atlas Bridge: 0.5.0",
		}),
	);
	assert.equal(url.origin + url.pathname, "https://github.com/HarrowedSpectre/atlas-lss-bridge/issues/new");
	assert.equal(url.searchParams.get("title"), "Не применяется урон");
	assert.equal(url.searchParams.get("labels"), "bug");
	const body = url.searchParams.get("body") ?? "";
	assert.ok(body.includes("## Что произошло"));
	assert.ok(body.includes("Цель выбрана, но HP не меняется."));
	assert.ok(body.includes("## Шаги воспроизведения"));
	assert.ok(body.includes("1. Бросить атаку"));
	assert.ok(body.includes("## Окружение"));
	assert.ok(body.includes("- LSS → Atlas Bridge: 0.5.0"));
});

test("buildFeedbackIssueUrl: запрос на улучшение открывает Issues с меткой enhancement", () => {
	const url = new URL(
		feedback.buildFeedbackIssueUrl({
			type: "feature",
			title: "Запрос на улучшение",
			description: "Хочу видеть подсказку.",
			steps: "",
			environment: "",
		}),
	);
	assert.equal(url.origin + url.pathname, "https://github.com/HarrowedSpectre/atlas-lss-bridge/issues/new");
	assert.equal(url.searchParams.get("labels"), "enhancement");
	const body = url.searchParams.get("body") ?? "";
	assert.ok(body.includes("## Что хотелось бы улучшить"));
	assert.ok(!body.includes("## Шаги воспроизведения"));
	assert.ok(!body.includes("## Окружение"));
});

test("formatFeedbackForClipboard: добавляет заголовок и текст обращения", () => {
	const text = feedback.formatFeedbackForClipboard({
		type: "bug",
		title: "Ошибка",
		description: "Описание",
		steps: "",
		environment: "",
	});
	assert.equal(text, "# Ошибка\n\n## Что произошло\n\nОписание\n");
});
