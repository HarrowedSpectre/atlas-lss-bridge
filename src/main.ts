import { App, Notice, Plugin, PluginSettingTab, Setting, requestUrl } from "obsidian";

const API_BASE = "https://api.longstoryshort.app";
const AUTH_URL = "https://longstoryshort.app/oauth/authorize/";
/** Полный адрес: https://HarrowedSpectre.github.io/atlas-lss-bridge/callback/ */
const REDIRECT_URI = "https://HarrowedSpectre.github.io/atlas-lss-bridge/callback/";
/** Захардкоженный client_id (регистрируется в LSS у @shakusky). */
const LSS_CLIENT_ID = "atlas-lss-bridge";
/** Протокол obsidian://, который открывает статическая страница-калбэк */
const OBSIDIAN_URI = "lss-atlas-bridge";

const SSE_URL = (roomId: string, rollExecutor?: string) =>
	`${API_BASE}/character-api/v1/rooms/${roomId}/events${rollExecutor ? `?rollExecutor=${rollExecutor}` : ""}`;

interface LSSSettings {
	clientId: string;
	extRoomId: string;
	roomName: string;
	// OAuth-токены
	accessToken: string;
	refreshToken: string;
	roomId: string;
	roomCode: string;
	refreshId: string;
	// Ручной токен на время до client_id
	manualToken: string;
	manualRoomId: string;
	autoConnect: boolean;
	// Формат опубликованных сообщений
	includeRoster: boolean;
	// Режим отображения бросков в Atlas:
	// "both"  — кубики Atlas + подпись с результатом LSS
	// "atlas" — только кубики Atlas (без подписи LSS)
	// "lss"   — без кубиков, только наглядная табличка/текст результата LSS
	rollMode: "both" | "atlas" | "lss" | "external";
	aoeDc: Record<string, number>; // DC по нормализованному имени заклинания
	aoeDcDefault: number;          // фолбэк, если точного DC в настройках нет
	// Внешние броски (rollExecutor): мост выполняет броски LSS костями Atlas и возвращает результат.
	rollExecutorId: string;   // стабильный id исполнителя (сохраняется между переподключениями)
}

const DEFAULT_SETTINGS: LSSSettings = {
	clientId: "atlas-lss-bridge",
	extRoomId: "",
	roomName: "Atlas Bridge",
	accessToken: "",
	refreshToken: "",
	roomId: "",
	roomCode: "",
	refreshId: "",
	manualToken: "",
	manualRoomId: "",
	autoConnect: false,
	includeRoster: true,
	rollMode: "both",
	aoeDc: {},
	aoeDcDefault: 15,
	rollExecutorId: "",
};

// ---- типы LSS Character API (упрощённо) ----
interface RosterEntry {
	characterId: string;
	name: string;
	color?: string;
}

interface RollEvent {
	id: string;
	characterId: string;
	roll: RoomRoll;
	originRequestId?: string;
}

interface SpellCastEvent {
	id: string;
	characterId: string;
	spell: { id: string; name: string; level: number; castLevel?: number };
	rolls: RoomRoll[];
}

interface AoESpell { shape: string; size: number; save: number; damage: string; type: string; half: boolean; }
function spellToAoe(name: string): AoESpell | null {
	const n = normName(name);
	if (/огненн[а-я]*\s*шар|fireball/i.test(n)) return { shape: "circle", size: 20, save: 1, damage: "8d6", type: "fire", half: true };   // спас ЛОВ (DEX=1)
	if (/конус\s+холода|cone of cold/i.test(n)) return { shape: "cone", size: 60, save: 2, damage: "8d8", type: "cold", half: true };      // спас ТЕЛ (CON=2)
	return null;
}

interface RoomRoll {
	record: {
		formula: string;
		notation?: string;
		total: number;
		label?: string;
		meta?: { title?: string; kind?: string; subtitle?: string };
		parts?: RollPart[];
	};
	display?: { title?: string; kindLabel?: string; isCritHit?: boolean };
}

/** Элемент разложения броска LSS (record.parts): кубик/оператор/число.
 *  Для заклинаний кубик может нести массив выпавших граней в `faces[].value`
 *  и итог группы в `value`; для бросков атаки `value` — отдельное значение кубика. */
type RollPart =
	| { type: "dice"; notation: string; value: number; sides?: number; faces?: ReadonlyArray<{ value?: number; initial?: number; sides?: number; kept?: boolean }> }
	| { type: "op"; op: string }
	| { type: "number"; value: number }
	| { type?: string; value?: number; op?: string };

type SSEMessage = { event: string; data: string };

/** Публичный API Atlas (tableChat), как геттер в плагине atlas-vtt */
interface AtlasTableChat {
	running: boolean;
	post(arg: { text: string }): Promise<{ ok: boolean; reason?: string }>;
}

function getAtlasTableChat(app: App): AtlasTableChat | null {
	try {
		const apis = (app as unknown as { plugins?: { plugins?: Record<string, unknown> } })
			.plugins?.plugins;
		const atlas = apis?.["atlas-vtt"] as
			| { tableChat?: AtlasTableChat }
			| undefined;
		if (atlas && atlas.tableChat) return atlas.tableChat;
	} catch {
		/* ignore */
	}
	return null;
}

/** Минимальный интерфейс внутреннего DiceTool Atlas (view.serviceManager…getDiceTool()) */
interface AtlasDiceTool {
	rollDice(
		formula: string,
		opts?: Record<string, unknown>,
	): { total: number; formula?: string; rolls?: Array<number | { value?: number; result?: number }> } | null;
}

/** Минимальный интерфейс записи в Table Log Atlas (store.addDiceLogEntry) */
interface AtlasLogEntry {
	id: string;
	timestamp: number;
	formula: string;
	rolls?: Array<{ die: number; value: number; max: number }>;
	modifiers?: number;
	total: number;
	crit?: null | boolean;
	player?: string;
	source?: Record<string, unknown>;
}

interface AtlasStore {
	getState: () => {
		addDiceLogEntry: (entry: AtlasLogEntry) => void;
		isPlayerView?: boolean;
		objects?: { tokens?: Record<string, { id?: string; name?: string; statblockPath?: string }> };
	};
}

/** Найти активное приложение-вьюху Atlas (аналог atlasViews() в CC-ru). */
function getAtlasView(app: App): {
	serviceManager?: {
		getToolController?: () => {
			getDiceTool?: () => AtlasDiceTool | null;
		};
	};
	store?: AtlasStore;
} | null {
	try {
		const views: unknown[] = [];
		app.workspace.iterateAllLeaves((l: unknown) => {
			const v = (l as { view?: unknown }).view;
			if (
				v &&
				(v as { getViewType?: () => string }).getViewType?.() === "atlas-vtt"
			) {
				views.push(v);
			}
		});
		// Лист с фокусом, иначе первый
		const found =
			(views as Array<{ leaf?: unknown }>).find(
				(v) => v.leaf === app.workspace.getMostRecentLeaf?.(),
			) ??
			views[0] ??
			null;
		return (found as {
			serviceManager?: {
				getToolController?: () => {
					getDiceTool?: () => AtlasDiceTool | null;
				};
			};
			store?: AtlasStore;
		}) ?? null;
	} catch {
		return null;
	}
}

/** Собрать из record.parts наглядное разложение броска LSS, напр. "7 + 2 = 9".
 *  Кубики показывают фактические грани (часть), числа — модификаторы. */
/** Нормализовать имя для сравнения (строчные, уплотнить пробелы). */
function normName(s: string): string {
	return String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}

function formatRollParts(parts: RollPart[] | undefined, total: number): string {
	if (!parts || parts.length === 0) return String(total);
	const tokens: string[] = [];
	for (const p of parts) {
		if (p.type === "dice" && typeof p.value === "number") {
			tokens.push(String(p.value));
		} else if (p.type === "op") {
			tokens.push(p.op ?? "");
		} else if (p.type === "number" && typeof p.value === "number") {
			const v = p.value;
			tokens.push(v >= 0 ? `+ ${v}` : `- ${Math.abs(v)}`);
		}
	}
	// убрать пустые (операторы) и уплотнить
	const clean = tokens.filter((t) => t.trim() !== "");
	if (clean.length === 0) return String(total);
	return `${clean.join(" ").replace(/\+ \+/g, "+").replace(/\s+/g, " ")} = ${total}`;
}

/** Значения всех брошенных кубиков из разложения LSS в порядке их появления (для синхронизации визуала Atlas).
 *  Учитывает оба формата LSS: одиночный кубик (value — грань) и группу из NdX заклинания
 *  (faces[].value — фактические грани, value — их сумма). */
function facesFromParts(parts: RollPart[] | undefined): number[] {
	if (!parts) return [];
	const faces: number[] = [];
	for (const p of parts) {
		if (p.type !== "dice") continue;
		const dice = p as Extract<RollPart, { type: "dice" }>;
		if (Array.isArray(dice.faces) && dice.faces.length > 0) {
			// заклинание: группы с отдельными гранями
			for (const f of dice.faces) {
				if (typeof f.value === "number") faces.push(f.value);
			}
		} else if (typeof dice.value === "number") {
			// одиночный кубик (бросок атаки/спасброса)
			faces.push(dice.value);
		}
	}
	return faces;
}

/** Значения всех брошенных d20 из разложения (для наты при преимуществе/помехе). */
function d20sFromParts(parts: RollPart[] | undefined): number[] {
	if (!parts) return [];
	const vals: number[] = [];
	for (const p of parts) {
		if (p.type === "dice" && typeof (p as { notation?: string }).notation === "string" && /d20/i.test(String((p as { notation?: string }).notation)) && typeof p.value === "number") {
			vals.push(p.value);
		}
	}
	return vals;
}

/** Натуральное значение кости атаки: для преимущества берём наибольшую d20 (kh), для помехи — наименьшую (kl). */
function lssNat(d20s: number[], notation: string, total: number): number | null {
	if (d20s && d20s.length) {
		if (/kh|advantage|преимущест/i.test(notation)) return Math.max(...d20s);
		if (/kl|disadvantage|помех/i.test(notation)) return Math.min(...d20s);
		return d20s[d20s.length - 1];
	}
	return total <= 20 ? total : null;
}

/** Прочитать SSE-поток как асинхронный итератор фреймов.
 *  Используем node:https (desktop Obsidian = Electron) и читаем response как поток. */
async function* readSSE(
	url: string,
	token: string,
	signal: AbortSignal,
): AsyncGenerator<SSEMessage> {
	const https = require("node:https") as typeof import("node:https");

	const res = await new Promise<import("node:http").IncomingMessage>(
		(resolve, reject) => {
			const r = https.get(
				url,
				{
					headers: {
						Accept: "text/event-stream",
						Authorization: `Bearer ${token}`,
					},
				},
				(r2) => resolve(r2),
			);
			r.on("error", reject);
			signal.addEventListener("abort", () => r.destroy(), { once: true });
		},
	);

	if (res.statusCode !== 200) {
		throw new Error(`SSE status ${res.statusCode}`);
	}

	// Накопительный буфер и декодирование фреймов. Пытаемся прочитать очередной
	// фрейм из res, не блокируя хост (push-итератор поверх read-событий).
	let event = "message";
	const dataChunks: string[] = [];
	let buffer = "";
	let queue: SSEMessage[] = [];
	let ended = false;
	let notify: (() => void) | null = null;
	const wake = () => {
		notify?.();
		notify = null;
	};

	// Ожидание завершения чтения в отдельном "фоне": слушаем 'data'/'end'.
	// Вместо for-await (он блокируется) используем события.
	res.setEncoding("utf8");
	res.on("data", (chunk: string) => {
		buffer += chunk;
		let nl: number;
		while ((nl = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, nl).replace(/\r$/, "");
			buffer = buffer.slice(nl + 1);
			if (line.startsWith("event:")) event = line.slice(6).trim();
			else if (line.startsWith("data:")) dataChunks.push(line.slice(5).trim());
			else if (line === "") {
				if (dataChunks.length) {
					queue.push({ event, data: dataChunks.join("\n") });
					dataChunks.length = 0;
					event = "message";
				}
			}
			// доп. поле id:ignored (не нужно для дедупа — используем data.id)
		}
		wake();
	});
	res.on("end", () => {
		ended = true;
		wake();
	});
	res.on("close", () => {
		ended = true;
		wake();
	});
	res.on("error", (e) => {
		queue.push({ event: "__error", data: String(e.message ?? e) });
		ended = true;
		wake();
	});

	try {
		while (!signal.aborted) {
			if (queue.length) {
				const m = queue.shift();
				if (m) yield m;
				continue;
			}
			if (ended) break;
			await new Promise<void>((r) => {
				notify = r;
				// fallback-wake каждые 300мс на всякий случай
				setTimeout(wake, 300);
			});
		}
	} finally {
		res.destroy();
	}
}

export default class LssAtlasBridgePlugin extends Plugin {
	declare settings: LSSSettings;
	private controller: AbortController | null = null;
	private reconnectTimer: number | null = null;
	private reconnectDelay = 3000;
	private stopped = false;
	private seenIds = new Set<string>();
	private roster = new Map<string, string>(); // characterId -> name
	private charInfo = new Map<string, { name: string; race?: string; class?: string }>(); // characterId -> сведения из снимка
	statusEl: HTMLInputElement | null = null;
	logEl: HTMLElement | null = null;
	private logLines: { ts: number; text: string }[] = [];
	private ribbonEl: HTMLElement | null = null;
	private notifyTimer: number | null = null;
	private connected = false;
	// ---- внешние броски (rollExecutor) ----
	executorReady = false; // подтвердил ли LSS готовность исполнителя (публичный: меняется в логе настроек)
	private rollResults = new Map<string, { faces?: number[]; seed?: number }>(); // requestId → результат (дедуп)
	private lastAttackCrit = new Map<string, boolean>(); // characterId → последний бросок атаки был критическим (nat20; одноразово)

	/** Добавить строку во внутренний лог (и продублировать в консоль для отладки). */
	log(text: string) {
		this.logLines.push({ ts: Date.now(), text });
		if (this.logLines.length > 300) this.logLines.shift();
		console.log(`[LSS-Atlas] ${text}`);
		this.renderLog();
	}

	/** Перерисовать панель лога, если она есть и открыта. */
	renderLog() {
		if (!this.logEl) return;
		this.logEl.empty();
		for (const line of this.logLines.slice(-100)) {
			const t = new Date(line.ts).toLocaleTimeString();
			this.logEl.createDiv({ cls: "lss-log-line", text: `[${t}] ${line.text}` });
		}
		this.logEl.scrollTop = this.logEl.scrollHeight;
	}

	async onload() {
		await this.loadSettings();
		// Режим всегда фиксирован на «Внешние броски»; остальные закомментированы (см. rollModeDesc/настройки).
		if (this.settings.rollMode !== "external") {
			this.settings.rollMode = "external";
			await this.saveSettings();
		}
		this.ensureRollExecutorId();
		this.syncLssModeToCC();
		this.addSettingTab(new LssSettingTab(this.app, this));

		this.ribbonEl = this.addRibbonIcon("dices", "LSS → Atlas: подключить", () =>
			void this.connect(),
		);
		this.addCommand({
			id: "connect",
			name: "Подключиться к комнате LSS",
			callback: () => void this.connect(),
		});
		this.addCommand({
			id: "disconnect",
			name: "Отключиться от комнаты LSS",
			callback: () => void this.disconnect(),
		});
		this.addCommand({
			id: "oauth",
			name: "Авторизоваться в LSS (client_id)",
			callback: () => void this.authFlow(),
		});

		this.registerObsidianProtocolHandler(OBSIDIAN_URI, (params) => {
			void this.handleCallback(params);
		});

		if (this.settings.autoConnect) void this.connect();
	}

	onunload() {
		this.disconnect();
	}

	// ---- соединение ----

	async connect() {
		const token = this.settings.manualToken || this.settings.accessToken;
		const roomId = this.settings.manualRoomId || this.settings.roomId;

		if (!token || !roomId) {
			new Notice(
				"LSS → Atlas: нужен токен и roomId. Настройте OAuth (client_id) или введите их вручную.",
			);
			this.log("ошибка: нет токена или roomId для подключения");
			return;
		}

		this.log(`подключение к комнате ${roomId} …`);
		this.stopped = false;
		this.disconnect();
		this.controller = new AbortController();
		this.setIndicator("warn");
		await this.runStream(roomId, token, this.controller.signal);
	}

	disconnect() {
		if (this.reconnectTimer !== null) {
			window.clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.notifyTimer !== null) {
			window.clearTimeout(this.notifyTimer);
			this.notifyTimer = null;
		}
		this.controller?.abort();
		this.controller = null;
		if (this.statusEl) this.statusEl.value = "Отключено";
		this.connected = false;
		this.setIndicator("idle");
	}

	/** Закрыть поток при закрытии/смене стола (вызывается на 'active-leaf-change' и layout) */
	onTableClosed() {
		if (this.stopped) return;
		this.stopped = true;
		this.disconnect();
	}

	private setStatus(text: string) {
		if (this.statusEl) {
			this.statusEl.value = text;
			this.statusEl.title = text;
		}
		this.log(`статус: ${text}`);
	}

	/** Цвет лампы на иконке быстрого подключения: ok/warn/err/idle */
	private setIndicator(state: "ok" | "warn" | "err" | "idle") {
		if (!this.ribbonEl) return;
		const colors: Record<string, string> = {
			ok: "var(--color-green)",
			warn: "var(--color-yellow)",
			err: "var(--color-red)",
			idle: "var(--text-muted)",
		};
		const c = colors[state] ?? "var(--text-muted)";
		// инлайн-цвет надёжнее классов: Obsidian/Atlas красят svg через --icon-color/color/fill/stroke
		this.ribbonEl.style.setProperty("--icon-color", c);
		this.ribbonEl.style.color = c;
		this.ribbonEl.removeClass("lss-ind-ok", "lss-ind-warn", "lss-ind-err", "lss-ind-idle");
		this.ribbonEl.addClass("lss-ind-" + state);
	}

	private async runStream(roomId: string, token: string, signal: AbortSignal) {
		this.setStatus("Подключение…");
		const rollExec = this.settings.rollMode === "external"
			? this.ensureRollExecutorId()
			: undefined;
		try {
			for await (const msg of readSSE(SSE_URL(roomId, rollExec), token, signal)) {
				if (this.stopped || signal.aborted) break;
				if (msg.event === "heartbeat") continue;
				if (msg.event === "roster") {
					this.onRoster(msg.data);
					continue;
				}
				if (msg.event === "character") {
					this.onCharacter(msg.data);
					continue;
				}
				if (msg.event === "roll") {
					this.onRoll(msg.data);
					continue;
				}
				if (msg.event === "spell.cast") {
					this.onSpellCast(msg.data);
					continue;
				}
				if (msg.event === "roll.executor") {
					this.onRollExecutor(msg.data);
					continue;
				}
				if (msg.event === "roll.request") {
					this.onRollRequest(msg.data);
					continue;
				}
			}
			// Поток прерван намеренно (переподключение/остановка) — не пишем «Поток завершён».
			if (!this.stopped && !signal.aborted) this.setStatus("Поток завершён");
			else if (this.stopped) this.setStatus("Остановлено");
		} catch (e) {
			if (this.stopped || signal.aborted) return;
			this.setStatus("Обрыв соединения");
			const msg = String(e);
			// При 401 — обновляем токен и переоткрываем поток для того же room_id
			if (msg.includes("401") && (this.settings.refreshToken || this.settings.manualToken)) {
				this.log("получен 401, пробую обновить токен");
				if (this.settings.refreshToken) {
				new Notice("LSS → Atlas: токен истёк (401), обновляю…");
					const fresh = await this.refreshToken();
					if (fresh) {
						this.log("токен обновлён, переподключаюсь");
						void this.connect();
						return;
					}
					this.log("не удалось обновить токен");
					new Notice("LSS → Atlas: не удалось обновить токен.");
					this.scheduleReconnect();
					return;
				}
			}
			this.log(`обрыв соединения: ${msg}`);
			this.connected = false;
			this.setIndicator("err");
			new Notice(`LSS → Atlas: соединение оборвано (${msg}). Переподключение…`);
			this.scheduleReconnect();
		}
	}

	private scheduleReconnect() {
		if (this.stopped) return;
		this.reconnectDelay = Math.min(30000, this.reconnectDelay * 1.5);
		this.reconnectTimer = window.setTimeout(() => {
			this.reconnectTimer = null;
			void this.connect();
		}, this.reconnectDelay);
	}

	// ---- обработка событий ----

	private onRoster(data: string) {
		try {
			const res = JSON.parse(data) as { characters?: RosterEntry[] };
			this.roster.clear();
			this.charInfo.clear();
			for (const c of res.characters ?? []) {
				if (c.characterId && c.name) this.roster.set(c.characterId, c.name);
			}
			this.log(`roster: персонажей = ${this.roster.size}`);
			// Подключение активно — зелёная индикация + короткое уведомление (после подгрузки снимков)
			this.connected = true;
			this.syncLssModeToCC();
			this.setIndicator("ok");
			if (this.notifyTimer !== null) window.clearTimeout(this.notifyTimer);
			this.notifyTimer = window.setTimeout(() => {
				this.notifyTimer = null;
				new Notice(
					this.roster.size > 0
						? `LSS → Atlas: подключение активно — ${this.connectedLabel()}.`
						: "LSS → Atlas: подключение активно (персонажей: 0).",
				);
			}, 1200);
			// Печатаем состав целиком, чтобы мастер увидел, что комната подключена.
			// Каждое имя персонажа — на новой строке.
			if (this.settings.includeRoster) {
				const names = [...this.roster.values()].join("\n");
				this.post(`🎲 LSS: комната подключена — персонажи:\n${names || "(пусто)"}`);
			}
		} catch (e) {
			console.warn("[LSS-Atlas] roster parse error", e);
		}
	}

	/** Обработка события character — полный снимок персонажа (раса/класс). */
	private onCharacter(data: string) {
		try {
			const st = JSON.parse(data) as {
				characterId?: string;
				snapshot?: { name?: string; race?: string; class?: string };
			};
			const id = st.characterId;
			const snap = st.snapshot;
			if (!id) return;
			this.charInfo.set(id, {
				name: snap?.name ?? this.roster.get(id) ?? "",
				race: snap?.race,
				class: snap?.class,
			});
			this.log(`снимок: ${snap?.name ?? id} (${snap?.race ?? "?"} — ${snap?.class ?? "?"})`);
		} catch (e) {
			console.warn("[LSS-Atlas] character parse error", e);
		}
	}

	/** Строка «Имя Раса-Класс» для подключённых персонажей. */
	private connectedLabel(): string {
		const parts: string[] = [];
		for (const id of this.roster.keys()) {
			const name = this.roster.get(id) ?? "";
			const info = this.charInfo.get(id);
			if (info?.race || info?.class) {
				parts.push(`${name} ${info.race ?? ""}${info.class ? "-" + info.class : ""}`.replace(/\s+/g, " ").trim());
			} else {
				parts.push(name);
			}
		}
		return parts.join(", ");
	}

	private onRoll(data: string) {
		try {
			const evt = JSON.parse(data) as RollEvent;
			if (this.seenIds.has(evt.id)) return;
			this.seenIds.add(evt.id);
			if (this.seenIds.size > 1000) {
				this.seenIds = new Set([...this.seenIds].slice(-500));
			}
			const char = this.roster.get(evt.characterId) ?? "??";
			const rec = evt.roll?.record;
			const title =
				evt.roll?.display?.title ||
				rec?.meta?.title ||
				rec?.label ||
				"Бросок";
			const formula = rec?.formula ?? "";
			const notation = rec?.notation ?? formula;
			const total = rec?.total ?? 0;
			const breakdown = formatRollParts(rec?.parts, total);
			const kind = evt.roll?.display?.kindLabel || rec?.meta?.kind || "";
			// Критический бросок атаки: LSS помечает его в display.isCritHit.
			// Используем этот флаг для передачи в CC; фолбэк — натуральная 20 (lssNat).
			const isAttack = /d20/i.test(notation) && !/проверк|спасброс|сброс|сложность/i.test(title + " " + kind);
			const nat = lssNat(d20sFromParts(rec?.parts), notation, total);
			const isCrit =
				evt.roll?.display?.isCritHit === true ||
				(isAttack && nat === 20 && d20sFromParts(rec?.parts).some((d) => d === 20));
			if (isAttack) this.lastAttackCrit.set(evt.characterId, isCrit);
			this.log(`бросок: ${char} — ${title} — ${formula} = ${total}${isCrit ? " (КРИТ)" : ""}`);
			this.post(`🎲 ${char}: ${title} — ${formula} = ${total}`);

			// Режим «внешние броски»: если этот roll-событие — результат броска, который уже
			// выполнил наш исполнитель (onRollRequest), кость Atlas уже показана при касте —
			// повторно не бросаем. Если originRequestId нет (LSS бросил сам) — показываем кость.
			const rolledByExecutor =
				this.settings.rollMode === "external" &&
				evt.originRequestId != null &&
				this.rollResults.has(evt.originRequestId);

			// Ручной спасбросок цели из LSS для ожидаемой AoE-области в CC.
			if (/спасброс|saving throw|saving throw check|проверк/i.test(title + " " + kind)
				&& /d20/i.test(notation) && typeof total === "number") {
				const dc = this.settings.aoeDcDefault;
				const cc = (this.app as unknown as { plugins?: { plugins?: Record<string, unknown> } })
					.plugins?.plugins?.["atlas-combat-companion"] as
					| { applyAoESave?: (e: Record<string, unknown>) => void } | undefined;
				cc?.applyAoESave?.({ attacker: char, total, dc });
			}
			const d20s = d20sFromParts(rec?.parts);
			if (!rolledByExecutor) {
				const facesRaw = facesFromParts(rec?.parts);
				const sides = this.dieSidesFromFormula(notation);
				// Преимущество/помеха (kh/kl): LSS даёт только сохранённую грань. Если граней
				// меньше, чем кубиков в формуле, сворачиваем нотацию на одну кость без дубля.
				const rollFormula = facesRaw.length > 0 && facesRaw.length < sides.length
					? this.collapseKhKlFormula(notation, facesRaw.length)
					: notation;
				this.atlasRoll(rollFormula, {
					label: title,
					tokenName: char,
					lss: breakdown,
					kind,
					faces: facesRaw,
				});
			}
			this.bridgeToCC(char, formula, notation, total, kind, title, d20s, isCrit, evt.characterId);
		} catch (e) {
			console.warn("[LSS-Atlas] roll parse error", e);
		}
	}

	/**
	 * Построить формулу для отрисовки кости Atlas, синхронизированную с гранями LSS.
	 * Для бросков преимущества/помехи (NdX kh/kl) LSS присылает в rec.parts только
	 * СОХРАНЁННУЮ грань (второй бросок недоступен). Если граней меньше, чем кубиков
	 * в формуле, сворачиваем kh/kl: рисуем ровно столько костей, сколько есть граней,
	 * без дублирования (которое давало две одинаковые d20). Итог совпадает с LSS,
	 * т.к. kh→max/kl→min от одних и тех же значений = само значение.
	 */
	private collapseKhKlFormula(formula: string, facesCount: number): string {
		if (facesCount === 0) return formula;
		const re = /(\d*)[dD](\d+)(?:kh|kl|dh|dl)\d+/gi;
		if (!re.test(formula)) return formula;
		// заменим кубик kh/kl на одиночный кубик того же размера
		return formula.replace(/(\d*)[dD](\d+)(?:kh|kl|dh|dl)\d+/gi, (_m, _n, s) => `1d${s}`);
	}

	/** Стабильный id исполнителя: генерируем при первом включении и сохраняем в настройках. */
	ensureRollExecutorId(): string {
		if (!this.settings.rollExecutorId) {
			this.settings.rollExecutorId =
				"lss-atlas-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
			void this.saveSettings();
		}
		return this.settings.rollExecutorId;
	}

	/** roll.executor — подтверждение готовности/занятости исполнителя. */
	private onRollExecutor(data: string) {
		try {
			const evt = JSON.parse(data) as { enabled?: boolean; code?: string };
			if (evt.enabled) {
				this.executorReady = true;
				this.log("Внешние броски: исполнитель готов — игроки могут включить «Управление бросками» в листе.");
			} else if (evt.code === "busy") {
				this.executorReady = false;
				this.log("Внешние броски: в комнате уже есть другой исполнитель (busy). Мост продолжает как обычный мост.");
			} else {
				this.executorReady = false;
			}
		} catch (e) {
			console.warn("[LSS-Atlas] roll.executor parse error", e);
		}
	}

	/** roll.request — LSS просит выполнить бросок: бросаем костями Atlas и возвращаем грани. */
	private onRollRequest(data: string) {
		try {
			const req = JSON.parse(data) as {
				requestId: string;
				characterId: string;
				formula: string;
				expiresAt: string;
				title?: string;
				intent?: "normal" | "advantage" | "disadvantage";
			};
			if (!req.requestId || !req.characterId || !req.formula) return;
			// Дедупликация: при повторной доставке того же requestId возвращаем тот же результат, не бросаем заново.
			const cached = this.rollResults.get(req.requestId);
			if (cached) {
				void this.answerRollRequest(req, cached);
				return;
			}
			const char = this.roster.get(req.characterId) ?? req.title ?? req.characterId;
			const view = getAtlasView(this.app);
			const dice = view?.serviceManager?.getToolController?.()?.getDiceTool?.();
			if (!dice?.rollDice) {
				this.log(`Внешний бросок: нет DiceTool Atlas, запрос отклонён (${req.formula})`);
				return;
			}
			const label = req.title ? `${char} ${req.title}`.trim() : char;
			try {
				const r = dice.rollDice(req.formula, {
					type: "statblock",
					acc: true,
					tokenName: char,
					abilityName: label,
				});
				if (!r || typeof r.total !== "number") {
					this.log(`Внешний бросок: Atlas не вернул результат (${req.formula})`);
					return;
				}
				const faces = (r.rolls ?? [])
					.map((x) => (typeof x === "number" ? x : (x as { value?: number; result?: number }).value ?? (x as { value?: number; result?: number }).result))
					.filter((x): x is number => typeof x === "number");
				const result = { faces: faces.length ? faces : undefined };
				// Возвращаем результат в LSS.
				void this.answerRollRequest(req, result);
				// Кэшируем для дедупликации повторов.
				if (faces.length) this.rollResults.set(req.requestId, { faces });
				if (this.rollResults.size > 500) this.rollResults = new Map([...this.rollResults].slice(-250));
				this.log(`Внешний бросок: ${char} — ${req.formula} = ${r.total} (faces ${faces.join(",")})`);
				this.post(`🎲 ${char}: ${req.title ?? "Бросок"} — ${req.formula} = ${r.total}`);
			} catch (e) {
				console.warn("[LSS-Atlas] roll.request parse error", e);
			}
		} catch (e) {
			console.warn("[LSS-Atlas] roll.request parse error", e);
		}
	}

	/** Ответить в LSS на запрос внешнего броска (POST dice.result.record). */
	private async answerRollRequest(
		req: { requestId: string; characterId: string },
		result: { faces?: number[]; seed?: number },
	) {
		try {
			const token = this.settings.manualToken || this.settings.accessToken;
			const roomId = this.settings.manualRoomId || this.settings.roomId;
			if (!token || !roomId) return;
			const body = {
				requestId: req.requestId,
				action: {
					type: "dice.result.record",
					rollRequestId: req.requestId,
					...(result.faces ? { faces: result.faces } : {}),
					...(result.seed != null ? { seed: result.seed } : {}),
				},
			};
			const res = await requestUrl({
				url: `${API_BASE}/character-api/v1/rooms/${roomId}/characters/${req.characterId}/commands`,
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${token}`,
				},
				body: JSON.stringify(body),
			});
			if (res.status >= 300) this.log(`Внешний бросок: отклонён (${res.status})`);
		} catch (e) {
			this.log(`Внешний бросок: ошибка ответа — ${String(e)}`);
		}
	}

	/** Передать бросок LSS в CC-ru (для полного флоу атаки мастера). */
	/** Синхронизировать режим работы моста с CC-ru (setLssMode). */
	syncLssModeToCC() {
		try {
			const cc = (this.app as unknown as { plugins?: { plugins?: Record<string, unknown> } })
				.plugins?.plugins?.["atlas-combat-companion"] as
				| { setLssMode?: (mode: string) => void }
				| undefined;
			cc?.setLssMode?.(this.settings.rollMode === "external" ? "both" : this.settings.rollMode);
		} catch (e) {
			console.warn("[LSS-Atlas] syncLssModeToCC error", e);
		}
	}

	private bridgeToCC(
		char: string,
		formula: string,
		notation: string,
		total: number,
		kind: string,
		title: string,
		d20s: number[] = [],
		isCrit = false,
		characterId?: string,
	) {
		try {
			const cc = (this.app as unknown as { plugins?: { plugins?: Record<string, unknown> } })
				.plugins?.plugins?.["atlas-combat-companion"] as
				| { receiveFromBridge?: (evt: Record<string, unknown>) => void }
				| undefined;
			if (!cc?.receiveFromBridge) return;
			// Передаём LSS-броски в CC-ru в режиме «Оба» или «Только LSS» и когда мост подключён;
			// в режиме «Только Atlas» мост не вмешивается, CC-ru работает со своими бросками Atlas.
			const isD20 = /d20/i.test(notation);
			// «Только Atlas»: мост инициирует нативный бросок Atlas от токена атакующего;
			// CC-ru обработает его как свою атаку (значение LSS игнорируется).
			if (this.settings.rollMode === "atlas") {
				if (isD20) void this.nativeAtlasAttack(char, title, notation);
				return;
			}
			if (!this.connected) return;
			const dmgFormula = notation || formula;
			// Проверки/спасброски (не атаки) не передаём в CC-ru: там нет выбора токена-цели,
			// и CC не должен предлагать кликнуть по цели на такие броски (режимы «Оба»/«LSS»).
			const isCheckSave = /проверк|спасброс|сброс|сложность|saving\s*throw|ability\s*check|skill\s*check|\bcheck\b|\bsave\b/i.test(title + " " + kind);
			const isHeal = /лечени|heal|healing|восстанов|исцел|лечит/i.test(title + " " + kind);
			// Атаку передаём сразу (окно выбора цели появляется сразу), урон — отдельным вызовом.
			if (isD20 && isCheckSave) return;
			if (!isD20 && isHeal) {
				// Лечение из LSS: CC кликом выбирает токен и восстанавливает ему HP.
				cc.receiveFromBridge({ attacker: char, abilityName: title, healTotal: total, healFormula: formula || notation, healOnly: true, kind });
				return;
			}
			// Урон, следующий после критической атаки того же персонажа: LSS уже посчитал удвоенные
			// кости урона, поэтому число не меняем, но помечаем карточку как критическую.
			// Крит-статус одноразовый: сбрасываем после применения, чтобы не пометить следующий обычный урон.
			let dmgCrit = false;
			if (!isD20 && characterId != null) {
				dmgCrit = this.lastAttackCrit.get(characterId) === true;
				this.lastAttackCrit.delete(characterId);
			}
			cc.receiveFromBridge(
				isD20
					? {
							attacker: char,
							nat: lssNat(d20s, notation, total),
							total: total,
							abilityName: title,
							isAttack: true,
							crit: isCrit,
						}
					: { attacker: char, abilityName: title, damageTotal: total, damageFormula: dmgFormula, damageOnly: true, kind, crit: dmgCrit },
			);
		} catch (e) {
			console.warn("[LSS-Atlas] bridgeToCC error", e);
		}
	}

	/** Инициировать нативный бросок Atlas-атаки от токена атакующего (режим «Только Atlas»).
 *  Бросок без acc:true, чтобы CC-ru обработал его как свою атаку. */
	private async nativeAtlasAttack(char: string, title: string, notation: string) {
		try {
			const view = getAtlasView(this.app);
			const toks = view?.store?.getState?.().objects?.tokens ?? {};
			const tok = (Object.values(toks) as Array<{ id?: string; name?: string; statblockPath?: string }>).find(
				(t) => t.name && normName(t.name) === normName(char),
			);
			const dice = view?.serviceManager?.getToolController?.()?.getDiceTool?.();
			if (!dice?.rollDice) {
				this.log("native: DiceTool Atlas не найден");
				return;
			}
			dice.rollDice(notation, {
				type: "statblock",
				acc: false,
				tokenId: tok?.id,
				tokenName: char,
				statblockPath: tok?.statblockPath,
				abilityName: title,
			});
			this.log(`native Atlas-атака: ${char} — ${notation}`);
		} catch (e) {
			console.warn("[LSS-Atlas] nativeAtlasAttack error", e);
		}
	}

	private onSpellCast(data: string) {
		try {
			const evt = JSON.parse(data) as SpellCastEvent;
			if (this.seenIds.has(evt.id)) return;
			this.seenIds.add(evt.id);
			const char = this.roster.get(evt.characterId) ?? "??";
			const name = evt.spell.name;
			const isHealSpell = /лечени|исцел|heal|healing|восстанов/i.test(name);
			// Массовое лечение: до скольких существ оно распространяется (кликов цели).
			const healTargets = /множественное\s*лечащее|mass\s*healing\s*word|mass\s*heal|молебен\s*лечения|prayer\s*of\s*healing|prayer\s*healing/i.test(name)
				? 6
				: 1;
			let healTotal = 0;
			let healFormula = "";
			const parts = (evt.rolls ?? []).map((r) => {
				const rec = r.record;
				const formula = rec?.formula ?? "";
				const notation = rec?.notation ?? formula;
				const total = rec?.total ?? 0;
				this.atlasRoll(notation, {
					label: `${name} ${rec?.meta?.title ?? ""}`.trim(),
					tokenName: char,
					faces: facesFromParts(rec?.parts),
				});
				// Лечащее заклинание: суммируем результат, чтобы передать в CC как лечение.
				if (isHealSpell && typeof total === "number") {
					healTotal += total;
					healFormula = healFormula ? `${healFormula} + ${formula}` : formula;
				}
				return `${formula} = ${total}`;
			});
			this.log(`заклинание: ${char} — ${name}${parts.length ? " — " + parts.join("; ") : ""}`);
			this.post(`✨ ${char}: ${name}${parts.length ? " — " + parts.join("; ") : ""}`);
			// Лечение из заклинания: клик по токену — кому восстанавливать HP.
			// Работает во всех режимах, включая «Только Atlas» (нужен выбор цели для CC).
			if (isHealSpell && healTotal > 0) {
				const cc = (this.app as unknown as { plugins?: { plugins?: Record<string, unknown> } })
					.plugins?.plugins?.["atlas-combat-companion"] as
					| { receiveFromBridge?: (evt: Record<string, unknown>) => void }
					| undefined;
				if (cc?.receiveFromBridge) {
					cc.receiveFromBridge({ attacker: char, abilityName: name, healTotal, healFormula, healOnly: true, kind: "spell", targets: healTargets });
				}
			}

			// AoE-заклинание: передаём в CC для выбора области/направления на карте.
			const aoe = spellToAoe(name);
			if (aoe) {
				const dc = this.settings.aoeDc?.[normName(name)] ?? this.settings.aoeDcDefault;
				const dmgTotal = (evt.rolls ?? []).reduce((s, r) => s + (r.record?.total ?? 0), 0);
				const cc = (this.app as unknown as { plugins?: { plugins?: Record<string, unknown> } })
					.plugins?.plugins?.["atlas-combat-companion"] as
					| { receiveFromBridge?: (e: Record<string, unknown>) => void } | undefined;
				if (cc?.receiveFromBridge) {
					const isAtlasMode = this.settings.rollMode === "atlas";
					cc.receiveFromBridge({
						attacker: char, abilityName: name, kind: "spell", aoe: true,
						shape: aoe.shape, size: aoe.size, save: aoe.save, dc,
						damage: aoe.damage, type: aoe.type, half: aoe.half,
						// "Оба"/"LSS": урон и спас из LSS (урон приходит числом, спас вручную в LSS).
						// "Atlas": CC бросает урон и спас нативно сам.
						bridgeDmg: isAtlasMode ? undefined : (dmgTotal || undefined),
						bridgeSave: !isAtlasMode,
					});
				}
				this.log(`AoE: ${char} — ${name} → ${aoe.shape} ${aoe.size} ft, DC ${dc}`);
			}
		} catch (e) {
			console.warn("[LSS-Atlas] spell.cast parse error", e);
		}
	}

	/**
	 * Отрисовать бросок настоящими кубиками Atlas в активной сцене.
	 * Работает офлайн(локально): получаем view Atlas через iterateAllLeaves и
	 * вызываем внутренний diceTool.rollDice (как это делает atlas-combat-companion).
	 * Поведение зависит от settings.rollMode:
	 *  - both  — кубики Atlas + подпись с результатом LSS
	 *  - atlas — только кубики Atlas
	 *  - lss   — без кубиков, только результат LSS (лог/публикация)
	 */
	private atlasRoll(
		formula: string,
		opts?: { label?: string; tokenName?: string; lss?: string; kind?: string; faces?: number[] },
	) {
		if (!formula) return;
		const mode = this.settings.rollMode ?? "both";
		// режим "lss": кубики не бросаем — показываем всплывающее уведомление с результатом LSS
		if (mode === "lss") {
			this.showLssNotice(opts?.tokenName, opts?.label, opts?.lss ?? formula, opts?.kind);
			this.logToTable(opts?.label ?? "Бросок", opts?.lss ?? formula, opts?.tokenName, formula, opts?.kind);
			return;
		}
		const view = getAtlasView(this.app);
		const dice = view?.serviceManager?.getToolController?.()?.getDiceTool?.();
		if (!dice?.rollDice) {
			this.log("не удалось найти DiceTool Atlas (нужна открытая сцена Atlas)");
			return;
		}
		try {
			const kindSuffix = opts?.kind ? ` (${opts.kind})` : "";
			const base = opts?.label ? `${opts.tokenName ?? ""} ${opts.label}${kindSuffix}`.trim() : "";
			// подпись с результатом LSS только в режиме "both"
			const abilityName =
				mode === "both" && opts?.lss ? `${base} · LSS ${opts.lss}`.trim() : base;
			const r = this.rollWithLssFaces(dice, formula, opts?.faces, {
				type: "statblock",
				acc: true,
				tokenName: opts?.tokenName,
				abilityName: abilityName || undefined,
			});
			if (r) this.log(`кубики Atlas: ${r.formula ?? formula} = ${r.total}`);
			else this.log("Atlas вернул пустой результат броска");
		} catch (e) {
			this.log(`ошибка rollDice: ${String(e)}`);
		}
	}

	/**
	 * Бросить кость Atlas, принудительно воспроизводя грани, выпавшие в LSS.
	 * Atlas отображает кубик через dice.inputs.random (float 0..1), где грань
	 * = floor(rnd * sides) + 1. Чтобы визуал совпадал с броском LSS, временно
	 * подменяем провайдер: для каждой грани LSS (в порядке броска, из rec.parts)
	 * подаём значение из интервала ]F-1, F]/sides, дающее ровно эту грань.
	 * Размеры кубиков извлекаем из формулы в том же порядке.
	 * Без faces — бросаем честно; лишние запросы random (explode/reroll) —
	 * добиваем честным random.
	 */
	private rollWithLssFaces(
		dice: { inputs?: { random?: () => number }; rollDice?: (f: string, s?: unknown) => { total: number; formula?: string } | null },
		formula: string,
		faces: number[] | undefined,
		src: Record<string, unknown>,
	): { total: number; formula?: string } | null {
		const roll = () => dice.rollDice?.(formula, src) ?? null;
		if (!faces || faces.length === 0 || !dice.inputs || typeof dice.inputs.random !== "function") {
			return roll();
		}
		const sidesByDie = this.dieSidesFromFormula(formula);
		if (sidesByDie.length === 0) return roll();
		const backupRandom = dice.inputs.random;
		const origFaces = [...faces];
		const queue = [...faces];
		let idx = 0;
		dice.inputs.random = () => {
			if (idx < sidesByDie.length && idx < queue.length) {
				const sides = sidesByDie[idx];
				const face = queue[idx++];
				// середина интервала ]face-1, face] / sides — безопасно для floor(rnd*sides)+1
				return Math.max(0, Math.min(0.999999, (face - 0.5) / sides));
			}
			return backupRandom();
		};
		try {
			const r = roll();
			if (r && typeof r.total === "number") {
				this.log(`кубики Atlas (синхро LSS): ${formula} = ${r.total} (грани ${origFaces.join(",")})`);
			}
			return r;
		} finally {
			dice.inputs.random = backupRandom;
		}
	}

	/** Извлечь размеры кубиков из формулы в порядке их появления (с учётом количества). */
	private dieSidesFromFormula(formula: string): number[] {
		const sides: number[] = [];
		const re = /(\d*)[dD](\d+)/g;
		let m: RegExpExecArray | null;
		while ((m = re.exec(formula)) !== null) {
			const count = m[1] === "" ? 1 : parseInt(m[1], 10) || 1;
			const s = parseInt(m[2], 10) || 20;
			for (let i = 0; i < count; i++) sides.push(s);
		}
		return sides;
	}

	/** Показать результат LSS как всплывающее уведомление Obsidian (режим "только LSS"). */
	private showLssNotice(tokenName?: string, label?: string, lss = "", kind?: string) {
		this.log(`LSS-результат (без кубиков): ${lss}`);
		const frag = document.createDocumentFragment();
		const card = frag.createDiv({ cls: "lss-notice" });
		card.createDiv({ cls: "lss-notice-label", text: tokenName || "Бросок" });
		if (label) card.createDiv({ cls: "lss-notice-title", text: kind ? `${label} (${kind})` : label });
		card.createDiv({ cls: "lss-notice-formula", text: lss });
		new Notice(frag, 8000);
	}

	/** Записать броск LSS в Table Log Atlas (виден и игрокам), работает офлайн. */
	private logToTable(label: string, lss: string, tokenName?: string, formula?: string, kind?: string) {
		try {
			const view = getAtlasView(this.app);
			const add = view?.store?.getState?.().addDiceLogEntry;
			if (!add) return;
			const m = lss.match(/=\s*(-?\d+)\s*$/);
			const total = m ? parseInt(m[1], 10) : NaN;
			const kindLabel = kind ? ` (${kind})` : "";
			const display = formula && !isNaN(total) ? `${tokenName ?? ""} ${label}${kindLabel} — ${total}`.trim() : `${tokenName ?? ""} ${label}${kindLabel} — ${lss}`.trim();
			add({
				id: "lss_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8),
				timestamp: Date.now(),
				formula: display,
				modifiers: 0,
				total: isNaN(total) ? 0 : total,
				crit: null,
				player: tokenName,
			});
			this.log("запись добавлена в Table Log Atlas");
		} catch (e) {
			this.log(`не удалось записать в Table Log Atlas: ${String(e)}`);
		}
	}

	/** Публикация через tableChat.post (готовый текст, без повторного броска) */
	private async post(text: string) {
		const tc = getAtlasTableChat(this.app);
		if (!tc) {
			this.log("Atlas не найден (нет tableChat)");
			this.setStatus("Atlas не активен");
			return;
		}
		if (!tc.running) {
			this.log("онлайн-стол Atlas не запущен, публикация пропущена");
			this.setStatus("Онлайн-стол не запущен");
			return;
		}
		try {
			const res = await tc.post({ text });
			if (!res.ok) this.setStatus(`Отклонено: ${res.reason ?? "?"}`);
			else this.setStatus("Отправлено");
		} catch (e) {
			this.setStatus(`Ошибка post: ${String(e)}`);
		}
	}

	// ---- OAuth ----

	/** Начать OAuth Authorization Code + PKCE; результат придёт на страницу-калбэк на GitHub Pages */
	async authFlow() {
		const clientId = LSS_CLIENT_ID;
		if (!clientId) {
			new Notice(
				"LSS → Atlas: укажите client_id (получите его у @shakusky после регистрации домена).",
			);
			return;
		}

		const verifier = randomVerifier();
		const challenge = await sha256Base64url(verifier);
		const state = randomVerifier();

		// Сохраняем verifier+state в памяти (сессия плагина), чтобы обработать при возврате
		(this as unknown as { __pending?: PendingAuth }).__pending = {
			verifier,
			state,
		};

		const params = new URLSearchParams({
			response_type: "code",
			client_id: clientId,
			redirect_uri: REDIRECT_URI,
			scope: "room:read room:command",
			state,
			code_challenge: challenge,
			code_challenge_method: "S256",
			ext_room_id: this.settings.extRoomId,
			room_name: this.settings.roomName || "Atlas Bridge",
		});

		window.open(`${AUTH_URL}?${params.toString()}`, "_blank");
	}

	/** Обработка obsidian://lss-atlas-bridge/callback?code=...&state=... */
	private async handleCallback(params: Record<string, string>) {
		if (params["error"]) {
			new Notice(`LSS → Atlas: авторизация отклонена (${params["error"]}).`);
			return;
		}
		const { code, state } = params;
		const pending = (this as unknown as { __pending?: PendingAuth }).__pending;
		if (!pending || pending.state !== state) {
			new Notice("LSS → Atlas: несоответствие state (запустите авторизацию заново).");
			return;
		}
		await this.exchangeCode(code, pending.verifier);
	}

	private async exchangeCode(code: string, verifier: string) {
		const body = {
			grant_type: "authorization_code",
			code,
			client_id: LSS_CLIENT_ID,
			redirect_uri: REDIRECT_URI,
			code_verifier: verifier,
		};
		try {
			const res = await requestUrl({
				url: `${API_BASE}/oauth/token`,
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
			const data = res.json as {
				access_token?: string;
				refresh_token?: string;
				room_id?: string;
				room_code?: string;
				error?: string;
			};
			if (res.status !== 200 || !data.access_token) {
				new Notice(`LSS → Atlas: обмен кода не удался: ${data.error ?? res.status}`);
				return;
			}
			this.settings.accessToken = data.access_token;
			this.settings.refreshToken = data.refresh_token ?? "";
			this.settings.roomId = data.room_id ?? "";
			this.settings.roomCode = data.room_code ?? "";
			this.settings.refreshId = crypto.randomUUID();
			await this.saveSettings();
			this.log(`OAuth готов: room_id=${data.room_id ?? "?"}, room_code=${data.room_code ?? "?"}, client=${LSS_CLIENT_ID}`);
			new Notice(`LSS → Atlas: подключено. Код комнаты для игроков: ${data.room_code ?? "—"}`, 8000);
			if (this.settings.autoConnect) void this.connect();
		} catch (e) {
			this.log(`ошибка обмена кода: ${String(e)}`);
			new Notice(`LSS → Atlas: ошибка обмена токена: ${String(e)}`);
		}
	}

	/** Обновить токен и переоткрыть поток для того же room_id */
	private async refreshToken(): Promise<string | null> {
		const clientId = LSS_CLIENT_ID;
		const refreshToken = this.settings.refreshToken;
		if (!clientId || !refreshToken) return null;
		try {
			const refreshId = crypto.randomUUID();
			const res = await requestUrl({
				url: `${API_BASE}/oauth/token`,
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					grant_type: "refresh_token",
					client_id: clientId,
					refresh_token: refreshToken,
					refresh_id: refreshId,
				}),
			});
			const data = res.json as {
				access_token?: string;
				refresh_token?: string;
				error?: string;
			};
			if (res.status !== 200 || !data.access_token) {
				return null;
			}
			this.settings.accessToken = data.access_token;
			if (data.refresh_token) this.settings.refreshToken = data.refresh_token;
			this.settings.refreshId = refreshId;
			await this.saveSettings();
			return data.access_token;
		} catch {
			return null;
		}
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}

interface PendingAuth {
	verifier: string;
	state: string;
}

// ---- PKCE helpers ----

function randomVerifier(): string {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	return base64url(bytes);
}

async function sha256Base64url(value: string): Promise<string> {
	const data = new TextEncoder().encode(value);
	const digest = await crypto.subtle.digest("SHA-256", data);
	return base64url(new Uint8Array(digest));
}

function base64url(bytes: Uint8Array): string {
	let s = "";
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ---- настройки ----

class LssSettingTab extends PluginSettingTab {
	plugin: LssAtlasBridgePlugin;
	constructor(app: App, plugin: LssAtlasBridgePlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName("Long Story Short → AtlasVTT (мост)")
			.setDesc(
				"Мастер подключает один SSE-поток комнаты; броски из roll/spell.cast публикуются игрокам через atlas.tableChat.post().",
			)
			.setHeading();

		new Setting(containerEl).setName("Статус").addText((t) => {
			t.inputEl.disabled = true;
			t.inputEl.placeholder = "—";
			this.plugin.statusEl = t.inputEl;
		});

		new Setting(containerEl)
			.setName("ext_room_id")
			.setDesc("Внешний ID комнаты (строка 1–128 символов).")
			.addText((t) =>
				t
					.setPlaceholder("")
					.setValue(this.plugin.settings.extRoomId)
					.onChange(async (v) => {
						this.plugin.settings.extRoomId = v.trim();
						await this.plugin.saveSettings();
					}),
			);

		// Системная информация: client_id (захардкожен), redirect_uri и внутренний room_id
		// (скрыты в спойлере, т.к. нужны только для отладки)
		const sysDetails = createEl("details", { parent: containerEl });
		sysDetails.createEl("summary", { text: "Системная информация" });

		new Setting(sysDetails)
			.setName("client_id")
			.setDesc("Захардкожен в коде плагина.")
			.addText((t) => {
				t.inputEl.disabled = true;
				t.setValue(LSS_CLIENT_ID);
			});

		new Setting(sysDetails)
			.setName("redirect_uri")
			.setDesc("Страница возврата (GitHub Pages) — фиксированный адрес.")
			.addText((t) => {
				t.inputEl.disabled = true;
				t.setValue(REDIRECT_URI);
			});

		new Setting(sysDetails)
			.setName("room_id (внутренний)")
			.setDesc("ID комнаты в LSS (используется в URL API).")
			.addText((t) => {
				t.inputEl.disabled = true;
				t.setValue(this.plugin.settings.roomId || "—");
			});

		new Setting(containerEl).setName("OAuth").setHeading();

		new Setting(containerEl)
			.setName("Подключить комнату через OAuth")
			.setDesc(
				"Откроет окно LSS; после входа вы попадёте на страницу возврата и нажмёте «Вернуться в Obsidian».",
			)
			.addButton((b) =>
				b.setButtonText("Авторизоваться").setCta().onClick(() => {
					void this.plugin.authFlow();
				}),
			);

		new Setting(containerEl).setName("Текущая комната").setHeading();

const roomCodeSetting = new Setting(containerEl)
			.setName("Код комнаты (для игроков)")
			.setDesc("Игроки вступают в комнату по этому коду в листе/приложении LSS.");
		roomCodeSetting.addText((t) => {
			t.inputEl.disabled = true;
			t.setValue(this.plugin.settings.roomCode || "—");
		});
		roomCodeSetting.addButton((b) =>
			b.setButtonText("Скопировать").onClick(async () => {
				const code = this.plugin.settings.roomCode;
				if (!code) {
					new Notice("Код комнаты ещё не получен.");
					return;
				}
				await navigator.clipboard.writeText(code);
				new Notice(`Код комнаты скопирован: ${code}`);
			}),
		);

		new Setting(containerEl)
			.setName("Управление соединением")
			.addButton((b) =>
				b.setButtonText("Подключить").onClick(() => void this.plugin.connect()),
			)
			.addButton((b) =>
				b.setButtonText("Отключить").onClick(() => this.plugin.disconnect()),
			);

		// Системная информация об ID комнаты (спойлер)
		const roomDetails = createEl("details", { parent: containerEl });
		roomDetails.createEl("summary", { text: "Информация о подключении" });

		new Setting(roomDetails)
			.setName("room_id (внутренний)")
			.setDesc("ID комнаты в LSS (используется в URL API).")
			.addText((t) => {
				t.inputEl.disabled = true;
				t.setValue(this.plugin.settings.roomId || "—");
			});

		new Setting(roomDetails)
			.setName("ext_room_id")
			.setDesc("Стабильный внешний ключ комнаты (задаётся этим плагином).")
			.addText((t) => {
				t.inputEl.disabled = true;
				t.setValue(this.plugin.settings.extRoomId || "—");
			});

		// Тестирование: ручной токен и room_id (LSS) скрыты в спойлере
		const testDetails = createEl("details", { parent: containerEl });
		testDetails.createEl("summary", { text: "Тестирование" });

		new Setting(testDetails)
			.setName("room_id (LSS)")
			.setDesc("24-символьный hex-идентификатор комнаты.")
			.addText((t) =>
				t
					.setPlaceholder("654000000000000000000001")
					.setValue(this.plugin.settings.roomId)
					.onChange(async (v) => {
						this.plugin.settings.roomId = v.trim();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(testDetails)
			.setName("Bearer-токен (ручной)")
			.setDesc("Можно вставить access_token напрямую для быстрых тестов.")
			.addText((t) =>
				t
					.setPlaceholder("eyJ…")
					.setValue(this.plugin.settings.manualToken)
					.onChange(async (v) => {
						this.plugin.settings.manualToken = v.trim();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Сообщать о составе (roster)")
			.setDesc("Появляется ли сообщение с именами персонажей при подключении.")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.includeRoster)
					.onChange(async (v) => {
						this.plugin.settings.includeRoster = v;
						await this.plugin.saveSettings();
					}),
			);

		// === ВЫБОР РЕЖИМА СКРЫТ: плагин всегда работает в режиме «Внешние броски».
		// Код ниже оставлен на случай возврата других режимов (см. также rollModeDesc).
		/*
		const rollSetting = new Setting(containerEl)
			.setName("Режим отображения бросков в Atlas")
			.setDesc(rollModeDesc(this.plugin.settings.rollMode))
			.addDropdown((d) =>
				d
					.addOptions({
						both: "Кубики Atlas + результат LSS (оба)",
						atlas: "Только кубики Atlas",
						lss: "Только результат LSS",
						external: "Внешние броски (мост бросает костями Atlas)",
					})
					.setValue(this.plugin.settings.rollMode)
					.onChange(async (v) => {
						const mode = v as "both" | "atlas" | "lss" | "external";
						this.plugin.settings.rollMode = mode;
						if (mode === "external") this.plugin.ensureRollExecutorId();
						await this.plugin.saveSettings();
						rollSetting.setDesc(rollModeDesc(mode));
						this.plugin.syncLssModeToCC();
						void this.plugin.connect();
					}),
			);
		*/

		new Setting(containerEl)
			.setName("Автоподключение")
			.setDesc("Подключаться к потоку при загрузке плагина.")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.autoConnect)
					.onChange(async (v) => {
						this.plugin.settings.autoConnect = v;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Журнал работы")
			.setDesc("Последние действия плагина. Обновляется вживую.")
			.setHeading();

		const logHolder = containerEl.createDiv({ cls: "lss-log" });
		logHolder.style.maxHeight = "240px";
		logHolder.style.overflowY = "auto";
		logHolder.style.backgroundColor = "var(--background-secondary)";
		logHolder.style.border = "1px solid var(--background-modifier-border)";
		logHolder.style.borderRadius = "6px";
		logHolder.style.padding = "6px";
		logHolder.style.fontFamily = "monospace";
		logHolder.style.fontSize = "12px";
		logHolder.style.whiteSpace = "pre-wrap";
		this.plugin.logEl = logHolder;

		this.plugin.renderLog();

		new Setting(containerEl)
			.addButton((b) =>
				b.setButtonText("Скопировать лог").onClick(() => {
					const logLines = (this.plugin as unknown as { logLines: { ts: number; text: string }[] }).logLines;
					const last100 = logLines.slice(-100);
					if (!last100.length) {
						new Notice("Журнал пуст.");
						return;
					}
					const text = last100
						.map((l) => `[${new Date(l.ts).toLocaleTimeString()}] ${l.text}`)
						.join("\n");
					void navigator.clipboard.writeText(text);
					new Notice(`Лог скопирован: ${last100.length} строк`);
				}),
			)
			.addButton((b) =>
				b.setButtonText("Очистить лог")
				.onClick(() => {
					const logLines = (this.plugin as unknown as { logLines: unknown[] }).logLines;
					logLines.length = 0;
					this.plugin.renderLog();
				}),
			);
	}
}