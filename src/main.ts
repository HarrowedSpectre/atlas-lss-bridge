import { App, Modal, Notice, Plugin, PluginSettingTab, Setting, TFile, requestUrl } from "obsidian";
import {
	buildSheetFieldsFromSnapshot,
	damagePartsFromSpellCard,
	formatLssCoins as formatCoins,
	magicMissileDartCount,
	planResourceChange,
	targetCountFromCard,
	temporaryHpFromSpellCard,
} from "./helpers";
import { FeedbackModal } from "./feedbackModal";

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

/** Explicit link between an LSS character and an AtlasVTT token for HP sync. */
interface HpLink {
	tokenId: string;
	statblockPath?: string;
	/** Last HP values applied from an LSS snapshot (runtime token resources.hp). */
	lastHpCurrent?: number;
	lastHpMax?: number;
	/** Last temp HP applied through Atlas Combat Companion (its settings.tempHp). */
	lastHpTemp?: number;
	lastSnapshotVersion?: string;
	/** Don't apply LSS snapshots older than this sheet version after a saved command. */
	minSnapshotVersion?: string;
	/** Ждёт решения мастера при расхождении HP после переподключения. */
	awaitingDecision?: boolean;
	/** HP, изменённые в Atlas, но не доставленные в LSS (лист закрыт или недоступен). */
	localChange?: {
		current: number;
		max: number;
		temp: number;
		at: number;
	};
	/** Последнее известное состояние условий LSS (коды conditionId). */
	lastConditions?: string[];
	lastConditionsVersion?: string;
	/** Состояния, изменённые в Atlas, но не доставленные в LSS (лист закрыт). */
	localConditions?: string[];
	/** Последний известный уровень истощения LSS (0–6). */
	lastExhaustion?: number;
	/** Уровень истощения из Atlas, не доставленный в LSS (лист закрыт). */
	localExhaustion?: number;
	/** In-flight command sent to LSS (Atlas → LSS sync). */
	pending?: {
		requestId: string;
		kind: "hp" | "temp" | "condition" | "exhaustion";
		action: Record<string, unknown>;
		delta?: number;
		targetHp?: number;
		targetTemp?: number;
		condition?: { code: string; active: boolean };
		exhaustion?: { level: number };
		baseVersion?: string;
		sentAt?: number;
		retries?: number;
		/** Человекочитаемое состояние до/после для журнала применения. */
		before?: string;
		after?: string;
	};
	/** Последние известные ресурсы LSS для обратной синхронизации Atlas → LSS. */
	lastResources?: Array<{ id: string; name: string; current: number; max: number | null }>;
	/** Индивидуальные переключатели синхронизации (undefined — наследовать глобальную настройку). */
	syncResources?: boolean;
	syncCoins?: boolean;
	syncSheetData?: boolean;
	syncPortrait?: boolean;
}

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
	// Связки персонаж LSS (characterId) → токен AtlasVTT для синхронизации HP.
	hpLinks: Record<string, HpLink>;
	// Применять HP и временные HP из снимков LSS к токенам Atlas (LSS → Atlas).
	hpSyncLssToAtlas: boolean;
	// Отправлять изменения HP и временных HP из Atlas в лист LSS (Atlas → LSS).
	hpSyncAtlasToLss: boolean;
	// Синхронизировать состояния (condition.add / condition.remove) в обе стороны.
	syncConditions: boolean;
	// Синхронизировать трату ячеек заклинаний LSS → счётчики cast_level в статблоках Atlas.
	syncSpellSlots: boolean;
	// Синхронизировать КД, характеристики, спасброски и навыки из снимка LSS в статблок Atlas.
	syncSheetData: boolean;
	// Синхронизировать портрет персонажа из LSS в изображение токена Atlas.
	syncPortrait: boolean;
	// Синхронизировать пользовательские ресурсы LSS ↔ счётчики lss_resources в статблоке Atlas.
	syncResources: boolean;
	// Ручные соответствия: Atlas condition id → код LSS (conditionId).
	conditionMap: Record<string, string>;
	// Ручной порог критического попадания по characterId (20 — обычный, 19 — Чемпион и т.п.).
	critRanges: Record<string, number>;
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
	hpLinks: {},
	hpSyncLssToAtlas: false,
	hpSyncAtlasToLss: false,
	syncConditions: false,
	syncSpellSlots: false,
	syncSheetData: false,
	syncPortrait: false,
	syncResources: false,
	conditionMap: {},
	critRanges: {},
};

/**
 * AtlasVTT 0.24.0: in memory a token keeps HP at `resources.hp` = { current, max }
 * (legacy top-level `token.hp` is migrated on load via Vv() and serialized back via $qe()).
 * A manually overridden maximum is tracked in `overriddenMax`; if `hp` is missing there,
 * statblock sync (Wjt) overwrites the maximum. Write HP/patch max only through these helpers.
 */
export const ATLAS_HP_KEY = "hp" as const;

const LSS_CONDITION_CODES = [
	"blinded",
	"charmed",
	"deafened",
	"frightened",
	"grappled",
	"incapacitated",
	"invisible",
	"paralyzed",
	"petrified",
	"poisoned",
	"prone",
	"restrained",
	"stunned",
	"unconscious",
] as const;
const LSS_CONDITION_SET = new Set<string>(LSS_CONDITION_CODES);
const ATLAS_EXHAUSTION_ID = "dnd5e-exhaustion";

interface AtlasTokenResource {
	current?: number;
	max?: number;
}

interface AtlasToken {
	id?: string;
	name?: string;
	imagePath?: string;
	statblockPath?: string;
	resources?: Record<string, AtlasTokenResource | undefined>;
	/** Legacy on-disk shape; may still appear before migration. */
	hp?: { current?: number; max?: number };
	overriddenMax?: string[];
	conditions?: string[];
	conditionValues?: Record<string, number | undefined>;
}

/** Read HP from the runtime token shape, falling back to legacy top-level hp. */
export function readAtlasTokenHp(tok: AtlasToken | undefined): { current: number; max: number } | null {
	const src = tok?.resources?.[ATLAS_HP_KEY] ?? tok?.hp;
	if (!src || typeof src.current !== "number" || typeof src.max !== "number") return null;
	return { current: src.current, max: src.max };
}

/** Build an updateToken patch for HP in the canonical runtime path; max change also marks overriddenMax. */
export function buildAtlasHpPatch(
	tok: AtlasToken,
	hp: { current: number; max: number },
	writeMax: boolean,
): { resources: Record<string, unknown>; overriddenMax?: string[] } {
	const max = Math.max(0, hp.max);
	const current = Math.max(0, Math.min(max, hp.current));
	const resources = { ...(tok.resources ?? {}), [ATLAS_HP_KEY]: { current, max } };
	if (!writeMax) return { resources };
	const overridden = new Set(tok.overriddenMax ?? []);
	overridden.add(ATLAS_HP_KEY);
	return { resources, overriddenMax: [...overridden] };
}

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
	spell: {
		id: string;
		name: string;
		level: number;
		castLevel?: number;
		payment?: string;
		card?: {
			attack?: { type?: string; bonus?: number; rollIndex?: number };
			effects?: Array<{ kind?: string; formula?: string; damageType?: string; rollIndex?: number }>;
			save?: { ability?: string; dc?: number };
			area?: { shape?: string; size?: number; unit?: string; width?: number; height?: number };
			target?: { type?: string; count?: number };
			description?: string;
		};
	};
	rolls: RoomRoll[];
}

interface LssSpellSlot {
	amount?: number;
	filled?: number;
	level?: number;
}

interface LssAbilityInfo {
	label?: string;
	score?: number;
	modifier?: number;
}

interface LssSaveInfo {
	label?: string;
	modifier?: number;
}

interface LssSkillInfo {
	id?: string;
	label?: string;
	name?: string;
	modifier?: number;
	isProf?: boolean;
}

interface LssAttackInfo {
	id?: string;
	name?: string;
	attackBonus?: number | string;
	damage?: string | null;
	damageType?: string;
}

interface LssCatalogSkill {
	id?: string;
	name?: string;
}

interface LssSnapshot {
	name?: string;
	avatar?: string;
	race?: string;
	class?: string;
	level?: number;
	experience?: number;
	ac?: number;
	hp?: {
		current?: number;
		max?: number;
		temp?: number;
		isDying?: boolean;
		deathFails?: number;
		deathSuccesses?: number;
	};
	attributes?: Record<string, LssAbilityInfo>;
	saves?: Record<string, LssSaveInfo>;
	skills?: LssSkillInfo[];
	passives?: Record<string, { label?: string; value?: number }>;
	initiative?: number;
	speed?: number;
	inspiration?: boolean;
	exhaustion?: number;
	statuses?: Array<{ kind?: string; id?: string; name?: string; locked?: boolean }>;
	attacks?: LssAttackInfo[];
		spellcasting?: { saveDC?: number; attackBonus?: number | string };
		spellSlots?: LssSpellSlot[];
	spellPactSlots?: LssSpellSlot[];
	preparedSpells?: Array<{ name?: string; level?: number }>;
	resources?: Array<{ id?: string; name?: string; current?: number; max?: number | null }>;
	hitDice?: { die?: string; current?: number; max?: number };
	coins?: Record<string, number>;
	catalog?: {
		attacks?: LssAttackInfo[];
		skills?: LssCatalogSkill[];
		spells?: Array<{ id?: string; name?: string; level?: number }> | null;
	};
}

const ABILITY_KEYS = ["str", "dex", "con", "int", "wis", "cha"] as const;
const ABILITY_LABELS: Record<string, string> = {
	str: "Сила",
	dex: "Ловкость",
	con: "Телосложение",
	int: "Интеллект",
	wis: "Мудрость",
	cha: "Харизма",
};

interface SpellSlotSyncJob {
	characterId: string;
	name: string;
	path: string;
	levels: Map<number, { amount: number; used: number }>;
	pact?: { amount: number; used: number };
	version?: string;
	signature: string;
	sigKey: string;
}

interface SheetDataSyncJob {
	characterId: string;
	name: string;
	path: string;
	fields: Record<string, unknown>;
	version?: string;
	signature: string;
	sigKey: string;
	fieldLabel?: string;
}

interface AoESpell { shape: string; size: number; save: number; dc?: number; damage: string; type: string; half: boolean; width?: number; }
function spellToAoe(name: string): AoESpell | null {
	const n = normName(name);
	if (/огненн[а-я]*\s*шар|fireball/i.test(n)) return { shape: "circle", size: 20, save: 1, damage: "8d6", type: "fire", half: true };   // спас ЛОВ (DEX=1)
	if (/конус\s+холода|cone of cold/i.test(n)) return { shape: "cone", size: 60, save: 2, damage: "8d8", type: "cold", half: true };      // спас ТЕЛ (CON=2)
	return null;
}

/** AoE-заклинание из структурированной карточки spell.card (площадь, спас, урон). */
function spellToAoeFromCard(spell: SpellCastEvent["spell"]): AoESpell | null {
	const card = spell.card;
	const area = card?.area;
	if (!area || typeof area.size !== "number" || !Number.isFinite(area.size)) return null;
	const shapeMap: Record<string, string> = {
		sphere: "circle",
		radius: "circle",
		cylinder: "circle",
		cone: "cone",
		cube: "square",
		square: "square",
		line: "line",
		wall: "line",
	};
	const shape = shapeMap[String(area.shape ?? "").toLowerCase()];
	if (!shape) return null;
	const factor = String(area.unit ?? "ft").toLowerCase() === "mi" ? 5280 : 1;
	const size = Math.max(0, area.size * factor);
	const effects = card?.effects ?? [];
	const dmgEffect = effects.find((e) => e?.kind === "damage");
	const saveMap: Record<string, number> = { str: 0, dex: 1, con: 2, int: 3, wis: 4, cha: 5 };
	const abil = String(card?.save?.ability ?? "").toLowerCase();
	const save = abil in saveMap ? saveMap[abil] : -1;
	const dc = typeof card?.save?.dc === "number" ? card.save.dc : undefined;
	const desc = String(card?.description ?? "");
	const damage = dmgEffect?.formula ?? "";
	const type = dmgEffect?.damageType ?? "";
	const half = /половин|half/i.test(desc) || (!desc && save >= 0 && !!damage);
	return {
		shape,
		size,
		save,
		dc,
		damage,
		type,
		half,
		width: typeof area.width === "number" ? area.width * factor : undefined,
	};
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

type SSEMessage = { event: string; data: string; id?: string };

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

/** Публичный API Atlas (0.4+): окно обновлений (companions.signIn) и разбор кубиков (dice.rolls). */
interface AtlasCompanionNote {
	version: string;
	date?: string;
	title?: string;
	markdown: string;
}
interface AtlasCompanionSignIn {
	id: string;
	repository: string;
	needsApi: { major: number; minor: number };
	notes: readonly AtlasCompanionNote[];
}
interface AtlasPublicApi {
	apiVersion?: string;
	atlasVersion?: string;
	companions?: { signIn(companion: AtlasCompanionSignIn): () => void };
	dice?: {
		rolls(text: string): ReadonlyArray<{ readonly text: string; readonly formula: string | null }>;
	};
}

function getAtlasPublicApi(app: App): AtlasPublicApi | null {
	try {
		const apis = (app as unknown as { plugins?: { plugins?: Record<string, unknown> } })
			.plugins?.plugins;
		const atlas = apis?.["atlas-vtt"] as { api?: AtlasPublicApi } | undefined;
		if (atlas && atlas.api) return atlas.api;
	} catch {
		/* ignore */
	}
	return null;
}

const ATLAS_NEEDS_API = { major: 0, minor: 4 };
const ATLAS_RELEASE_NOTES: AtlasCompanionNote[] = [
	{ version: "0.5.3", date: "2027-01-01", markdown: "Версия 0.5.3.\n\n- Регистрация в окне обновлений Atlas (Update Hub): `api.companions.signIn` с заметками релизов до установленной версии.\n- Обработка событий жизненного цикла Atlas: `atlas-vtt:api-ready` / `atlas-vtt:api-unload` (перерегистрация в Update Hub и пересканирование сцен)." },
	{ version: "0.5.2", date: "2026-12-27", markdown: "Версия 0.5.2.\n\n- В «Дополнительных синхронизациях» убраны дублирующие общие тумблеры карточки, портрета, ресурсов и монет — они настраиваются по персонажу в таблице связей.\n- Все переключатели синхронизации по умолчанию выключены." },
	{ version: "0.5.1", date: "2026-12-27", markdown: "Версия 0.5.1.\n\n- Добавлена форма обратной связи в настройках: ошибка открывает GitHub Issue с меткой `bug`, запрос на улучшение — с меткой `enhancement`.\n- Сведения об окружении в обращении можно отключать; в них добавлена проверка версии Atlas VTT.\n- Таблица связей персонажей стала шире и компактнее: окно настроек расширяется под таблицу, статблок показывается именем файла с полным путём в подсказке, кнопки действий не сжимаются.\n- Исправлено отображение чисел в закрытом списке «Крит» (`20`, `19–20`, `18–20`)." },
	{ version: "0.5.0", date: "2026-12-25", markdown: "Релиз 0.5.0: синхронизация пользовательских ресурсов LSS ↔ Atlas (lss_resources) и монет LSS → Atlas (lss_coins), карточки персонажа и портрета, индивидуальные переключатели по персонажу, диагностика (статус-бар, проверка синхронизации, экспорт журнала), передача в CC-ru типов урона по частям, временных HP и оплаты заклинаний, улучшения SSE/внешних бросков, тесты. Совместим с Atlas Combat Companion (RU) 0.3.3." },
	{ version: "0.4.0", date: "2026-12-23", markdown: "## LSS → Atlas Bridge v0.4.0\r\n\r\n- Двусторонняя синхронизация HP и временных HP с независимыми тумблерами **HP LSS → Atlas** и **HP Atlas → LSS**.\r\n- Синхронизация состояний и истощения в обе стороны.\r\n- Односторонняя синхронизация ячеек заклинаний **LSS → Atlas Statblock** (`cast_level.used`).\r\n- Таблица связей персонажей LSS с токенами и статблоками Atlas.\r\n- Единый журнал применения: персонаж, токен, было → стало, источник, `requestId`." },
	{ version: "0.3.1", date: "2026-12-17", markdown: "v0.3.1: settings polish — empty ext_room_id, autoconnect default off, connection section moved under room code, copy log button (last 100 events)" },
	{ version: "0.3.0", date: "2026-12-16", markdown: "**LSS → Atlas Bridge 0.3.0**\n\n- Внешние броски (rollExecutor): мост выполняет броски LSS костями Atlas и возвращает грани в лист — итог листа и кубики на карте совпадают.\n- Синхронизация визуала костей Atlas с фактическими бросками LSS (атаки, заклинания, преимущество/помеха без дублей).\n- Критические попадания: определяется по isCritHit, карточка CC помечается как критическая.\n- Массовое лечение (Множественное лечащее слово, Молебен лечения): выбор до 6 целей в CC.\n- Режим отображения зафиксирован на «Внешние броски» (прочие скрыты).\n- Список персонажей (roster) — каждое имя на новой строке." },
	{ version: "0.2.0", date: "2026-12-16", markdown: "## Изменения в 0.2.0\n\n### AoE-заклинания из LSS\n— `spellToAoe(name)` распознаёт «Огненный шар» (круг 20 футов, спас ЛОВ, 8d6 огнём) и «Конус холода» (конус 60 футов, спас ТЕЛ, 8d8 холодом).\n— В `onSpellCast` AoE передаётся в **Atlas Combat Companion** через `receiveFromBridge` (поля `aoe`, `shape`, `size`, `save`, `dc`, `damage`, `type`, `half`, `bridgeDmg`, `bridgeSave`).\n— `bridgeSave` учитывает режим: `true` для Оба/LSS, `false` для Atlas.\n\n### Спасброски и DC\n— Настройка `settings.aoeDc` (по нормализованному имени заклинания) с фолбэком `settings.aoeDcDefault` (по умолчанию 15).\n— Ручной спасбросок игрока из LSS перехватывается в `onRoll` и передаётся в CC через `cc.applyAoESave({ attacker, total, dc })`.\n\n### Прочее\n— Атаки: нативная атака Atlas в режиме «Только Atlas» (`nativeAtlasAttack`); урон/лечение отдельными вызовами.\n\n## Установка\nСм. [README](https://github.com/HarrowedSpectre/atlas-lss-bridge#readme). Собранный `main.js` копируется в `.obsidian/plugins/lss-atlas-bridge/`." },
];

/** Минимальный интерфейс внутреннего DiceTool Atlas (view.serviceManager…getDiceTool()) */
interface AtlasDiceTool {
	rollDice(
		formula: string,
		opts?: Record<string, unknown>,
		third?: unknown,
		extra?: Record<string, unknown>,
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
		selectedIds?: string[];
		objects?: { tokens?: Record<string, AtlasToken> };
		updateToken?: (tokenId: string, patch: Record<string, unknown>) => void;
	};
}

interface AtlasViewState {
	selectedIds?: string[];
	objects?: { tokens?: Record<string, AtlasToken> };
	updateToken?: (tokenId: string, patch: Record<string, unknown>) => void;
}

interface AtlasViewStore {
	getState: () => AtlasViewState;
	subscribe?: (listener: (state: AtlasViewState, prev: AtlasViewState) => void) => () => void;
}

interface CommandReceiptLike {
	requestId?: string;
	characterId?: string;
	phase?: string;
	code?: string;
	reason?: string;
	revision?: number;
	serverVersion?: string;
	result?: {
		current?: number;
		max?: number;
		temp?: number;
		condition?: string;
		active?: boolean;
		level?: number;
	};
}

interface CharacterStateResponse {
	characterId?: string;
	serverVersion?: string;
	snapshotVersion?: string | null;
	freshness?: string;
	snapshot?: LssSnapshot;
	actions?: string[];
	actionSchema?: string;
}

interface LssRollReceipt {
	phase?: string;
	code?: string;
	reason?: string;
	roll?: {
		record?: { formula?: string; notation?: string; total?: number };
		display?: { title?: string; kindLabel?: string };
	};
	rollId?: string;
}

interface HpMismatchItem {
	characterId: string;
	name: string;
	tokenId: string;
	lss: { current: number; max: number; temp: number };
	atlas: { current: number; max: number; temp: number };
	snapshotVersion?: string;
	freshness?: string;
}

/** Публичная часть Atlas Combat Companion, нужная для временных HP. */
interface AtlasCombatCompanionLike {
	getTemp?: (view: unknown, tokenId: string) => number;
	setTemp?: (view: unknown, tokenId: string, n: number) => void;
}

function getAtlasCombatCompanion(app: App): AtlasCombatCompanionLike | null {
	try {
		const apis = (app as unknown as { plugins?: { plugins?: Record<string, unknown> } }).plugins?.plugins;
		const cc = apis?.["atlas-combat-companion"] as AtlasCombatCompanionLike | undefined;
		if (cc && typeof cc.setTemp === "function") return cc;
	} catch {
		/* CC может быть не установлен */
	}
	return null;
}

interface AtlasViewLike {
	getViewType?: () => string;
	store?: AtlasViewStore;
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

function fingerprintString(s: string): string {
	let h = 2166136261;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return (h >>> 0).toString(36) + s.length.toString(36);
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

/** Разбить единый бросок Magic Missile (Nd4 + N) на урон каждой стрелы по граням. */
function magicMissileDartsFromRoll(roll: RoomRoll): number[] | null {
	const rec = roll.record;
	const formula = String(rec?.formula ?? rec?.notation ?? "").replace(/\s+/g, "");
	const m = /^(\d+)d4\+(\d+)$/i.exec(formula);
	if (!m) return null;
	const diceCount = Number(m[1]);
	const mod = Number(m[2]);
	if (!Number.isInteger(diceCount) || diceCount < 1 || mod !== diceCount) return null;
	const faces = facesFromParts(rec?.parts).filter((v) => Number.isFinite(v));
	if (faces.length !== diceCount) return null;
	return faces.map((f) => f + 1);
}
/** Одиночный бросок урона одной стрелы 1d4 + M (формула и модификатор). */
function magicMissileSingleDart(roll: RoomRoll): { total: number; mod: number } | null {
	const rec = roll.record;
	const formula = String(rec?.formula ?? rec?.notation ?? "").replace(/\s+/g, "");
	const m = /^1?d4\+(\d+)$/i.exec(formula);
	if (!m) return null;
	const mod = Number(m[1]);
	const total = Number(rec.total);
	if (!Number.isFinite(mod) || !Number.isFinite(total)) return null;
	return { total, mod };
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
	lastEventId?: string,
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
						...(lastEventId ? { "Last-Event-ID": lastEventId } : {}),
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
	let lastId: string | undefined;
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
			else if (line.startsWith("id:")) lastId = line.slice(3).trim();
			else if (line === "") {
				if (dataChunks.length) {
					queue.push({
						event,
						data: dataChunks.join("\n"),
						...(lastId ? { id: lastId } : {}),
					});
					dataChunks.length = 0;
					event = "message";
				}
			}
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
	private lastEventIds = new Map<string, string>(); // roomId -> последний обработанный SSE id
	private roster = new Map<string, string>(); // characterId -> name
	private charInfo = new Map<string, { name: string; race?: string; class?: string }>(); // characterId -> сведения из снимка
	private charStates = new Map<string, CharacterStateResponse>(); // characterId -> последний полный ответ состояния
	statusEl: HTMLInputElement | null = null;
	logEl: HTMLElement | null = null;
	private statusBarEl: HTMLElement | null = null;
	private statusText = "отключено";
	private indicatorState: "ok" | "warn" | "err" | "idle" = "idle";
	private logLines: { ts: number; text: string }[] = [];
	private ribbonEl: HTMLElement | null = null;
	private notifyTimer: number | null = null;
	private connected = false;
	// ---- внешние броски (rollExecutor) ----
	executorReady = false; // подтвердил ли LSS готовность исполнителя (публичный: меняется в логе настроек)
	private rollResults = new Map<string, { faces?: number[]; seed?: number }>(); // requestId → результат (дедуп)
	private lastAttackCrit = new Map<string, boolean>(); // characterId → последний бросок атаки был критическим (nat20; одноразово)
	private hpWarned = new Set<string>(); // дедуп предупреждений о связях HP (амбивалентность/сироты)
	// ---- Ячейки заклинаний LSS → Atlas Statblock (cast_level) ----
	private slotWarned = new Set<string>();
	private slotSignatures = new Map<string, string>(); // characterId:path → последняя записанная сигнатура used
	private slotVersions = new Map<string, string>(); // characterId → версия снимка, применённая к ячейкам
	private slotWritePending = new Map<string, SpellSlotSyncJob>();
	private slotWriteRunning = new Set<string>();
	private slotNameGuards = new Set<() => void>();
	// ---- Карточка персонажа и портрет LSS → Atlas ----
	private statblockChains = new Map<string, Promise<void>>();
	private sheetSignatures = new Map<string, string>();
	private sheetVersions = new Map<string, string>();
	private sheetWarned = new Set<string>();
	private resourceSignatures = new Map<string, string>();
	private resourceVersions = new Map<string, string>();
	private portraitBusy = new Set<string>();
	private avatarWarned = new Set<string>();
	// ---- HP Atlas → LSS ----
	private viewSubs = new Map<AtlasViewStore, () => void>();
	private hpTimers = new Map<string, number>();
	private rejectedStreak = new Map<string, number>();
	private conflictRetries = new Map<string, number>();
	private mismatchCounts = new Map<string, number>();
	private mismatchPending = new Set<string>();
	private mismatchQueue: HpMismatchItem[] = [];
	private mismatchModalOpen = false;
	private reconcileInFlight = false;
	private atlasUpdatesOff: (() => void) | null = null;

	/** Регистрация плагина в окне обновлений Atlas (companions.signIn). */
	private bindAtlasCompanions(api: AtlasPublicApi | null): void {
		try {
			if (this.atlasUpdatesOff) {
				try {
					this.atlasUpdatesOff();
				} catch {
					/* ignore */
				}
				this.atlasUpdatesOff = null;
			}
			if (!api || !api.companions || typeof api.companions.signIn !== "function") return;
			this.atlasUpdatesOff = api.companions.signIn({
				id: this.manifest.id,
				repository: "HarrowedSpectre/atlas-lss-bridge",
				needsApi: ATLAS_NEEDS_API,
				notes: ATLAS_RELEASE_NOTES,
			});
		} catch (e) {
			console.warn("[LSS-Atlas] companions.signIn", e);
		}
	}

	private onAtlasApiReady(): void {
		this.bindAtlasCompanions(getAtlasPublicApi(this.app));
		this.scanAtlasViews();
	}

	private onAtlasApiUnload(): void {
		this.bindAtlasCompanions(null);
		this.scanAtlasViews();
	}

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

		this.statusBarEl = this.addStatusBarItem();
		this.statusBarEl.addClass("lss-atlas-status");
		this.updateStatusBar();
		this.ribbonEl = this.addRibbonIcon("dices", "LSS → Atlas: подключить", () =>
			void this.connect(),
		);
		this.addCommand({
			id: "check-sync",
			name: "Проверить синхронизацию с LSS",
			callback: () => void this.checkSynchronizationNow(),
		});
		this.addCommand({
			id: "export-log",
			name: "Экспортировать журнал моста в файл",
			callback: () => void this.exportLogToFile(),
		});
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
			id: "open-lss-roll-panel",
			name: "Открыть панель бросков LSS",
			callback: () => this.openLssRollPanelForSelected(),
		});
		this.addCommand({
			id: "oauth",
			name: "Авторизоваться в LSS (client_id)",
			callback: () => void this.authFlow(),
		});

		this.registerObsidianProtocolHandler(OBSIDIAN_URI, (params) => {
			void this.handleCallback(params);
		});

		// Сканирование Atlas-вью: подписки на стор, новые вкладки, временные HP CC.
		this.registerInterval(window.setInterval(() => this.scanAtlasViews(), 1500));
		this.registerEvent(this.app.workspace.on("layout-change", () => this.scanAtlasViews()));
		this.registerEvent(this.app.workspace.on("atlas-vtt:api-ready" as never, () => this.onAtlasApiReady()));
		this.registerEvent(this.app.workspace.on("atlas-vtt:api-unload" as never, () => this.onAtlasApiUnload()));
		this.app.workspace.onLayoutReady(() => this.onAtlasApiReady());
		this.registerEvent(
			this.app.metadataCache.on("changed", (file, _data, cache) => {
				const fm = cache?.frontmatter as Record<string, unknown> | undefined;
				if (fm && fm.lss_resources !== undefined) this.onStatblockMetadataChanged(file.path, fm);
			}),
		);
		// Сбросить зависшие pending-команды старше 5 минут (например, после перезапуска).
		let clearedStale = false;
		for (const link of Object.values(this.settings.hpLinks)) {
			if (link.pending && (!link.pending.sentAt || Date.now() - link.pending.sentAt > 5 * 60 * 1000)) {
				link.pending = undefined;
				clearedStale = true;
			}
		}
		if (clearedStale) void this.saveSettings();
		this.scanAtlasViews();

		if (this.settings.autoConnect) void this.connect();
	}

	onunload() {
		this.bindAtlasCompanions(null);
		this.disposeHpSync();
		this.disconnect();
		this.statusBarEl?.remove();
		this.statusBarEl = null;
	}

	// ---- соединение ----

	async connect(reconnect = false) {
		const token = this.settings.manualToken || this.settings.accessToken;
		const roomId = this.settings.manualRoomId || this.settings.roomId;

		if (!token || !roomId) {
			new Notice(
				"LSS → Atlas: нужен токен и roomId. Настройте OAuth (client_id) или введите их вручную.",
			);
			this.log("ошибка: нет токена или roomId для подключения");
			return;
		}

		this.log(`подключение к комнате ${roomId}${reconnect ? " (восстановление потока)" : ""} …`);
		this.stopped = false;
		this.disconnect();
		this.controller = new AbortController();
		this.setIndicator("warn");
		const lastEventId = reconnect ? this.lastEventIds.get(roomId) : undefined;
		await this.runStream(roomId, token, this.controller.signal, lastEventId);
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
		this.statusText = text;
		if (this.statusEl) {
			this.statusEl.value = text;
			this.statusEl.title = text;
		}
		this.updateStatusBar();
		this.log(`статус: ${text}`);
	}

	private updateStatusBar() {
		if (!this.statusBarEl) return;
		const dot = this.indicatorState === "ok" ? "●" : this.indicatorState === "warn" ? "◐" : this.indicatorState === "err" ? "○" : "·";
		this.statusBarEl.setText(`${dot} LSS: ${this.statusText}`);
		this.statusBarEl.title = `LSS → Atlas: ${this.statusText}`;
		this.statusBarEl.style.color =
			this.indicatorState === "ok"
				? "var(--color-green)"
				: this.indicatorState === "warn"
					? "var(--color-yellow)"
					: this.indicatorState === "err"
						? "var(--color-red)"
						: "var(--text-muted)";
	}

	/** Цвет лампы на иконке быстрого подключения: ok/warn/err/idle */
	private setIndicator(state: "ok" | "warn" | "err" | "idle") {
		this.indicatorState = state;
		this.updateStatusBar();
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

	private async runStream(
		roomId: string,
		token: string,
		signal: AbortSignal,
		lastEventId?: string,
	) {
		this.setStatus("Подключение…");
		const rollExec = this.settings.rollMode === "external"
			? this.ensureRollExecutorId()
			: undefined;
		try {
			for await (const msg of readSSE(SSE_URL(roomId, rollExec), token, signal, lastEventId)) {
				if (this.stopped || signal.aborted) break;
				if (msg.id) this.lastEventIds.set(roomId, msg.id);
				if (msg.event === "heartbeat") continue;
				if (msg.event === "__error") throw new Error(`SSE stream: ${msg.data}`);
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
				if (msg.event === "command") {
					this.onCommandEvent(msg.data);
					continue;
				}
			}
			// Поток закрыт сервером/сетью без исключения — тоже переподключаемся.
			if (!this.stopped && !signal.aborted) {
				this.setStatus("Поток завершён — переподключение…");
				this.connected = false;
				this.setIndicator("warn");
				this.scheduleReconnect();
			} else if (this.stopped) this.setStatus("Остановлено");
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
						void this.connect(true);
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
		if (this.stopped || this.reconnectTimer !== null) return;
		this.reconnectDelay = Math.min(30000, this.reconnectDelay * 1.5);
		this.reconnectTimer = window.setTimeout(() => {
			this.reconnectTimer = null;
			void this.connect(true);
		}, this.reconnectDelay);
	}

	// ---- связи HP: characterId ↔ токен Atlas ----

	/** Все открытые Atlas-вью с доступным стором. */
	private atlasViews(): Array<{ view: AtlasViewLike; store: AtlasViewStore }> {
		const out: Array<{ view: AtlasViewLike; store: AtlasViewStore }> = [];
		try {
			this.app.workspace.iterateAllLeaves((leaf) => {
				const view = (leaf as { view?: unknown }).view as AtlasViewLike | undefined;
				if (view?.getViewType?.() !== "atlas-vtt") return;
				if (!view.store?.getState) return;
				out.push({ view, store: view.store });
			});
		} catch {
			/* Atlas может быть не установлен/не открыт */
		}
		return out;
	}

	/** Токены всех открытых Atlas-вью: tokenId → токен. */
	getAtlasTokens(): Map<string, AtlasToken> {
		const out = new Map<string, AtlasToken>();
		for (const { store } of this.atlasViews()) {
			const tokens = store.getState().objects?.tokens;
			if (!tokens) continue;
			for (const [id, tok] of Object.entries(tokens)) {
				if (!tok || typeof tok !== "object") continue;
				if (!out.has(id)) out.set(id, { ...tok, id: tok.id ?? id });
			}
		}
		return out;
	}

	/** Выделенные в Atlas токены (по всем открытым вью). */
	getSelectedAtlasTokens(): AtlasToken[] {
		const out = new Map<string, AtlasToken>();
		for (const { store } of this.atlasViews()) {
			const st = store.getState();
			const ids = st.selectedIds ?? [];
			const tokens = st.objects?.tokens ?? {};
			for (const id of ids) {
				const tok = tokens[id];
				if (tok) out.set(id, { ...tok, id: tok.id ?? id });
			}
		}
		return [...out.values()];
	}

	/** Известные персонажи LSS: roster, снимки и уже существующие связи. */
	getKnownCharacterIds(): string[] {
		return [...new Set([...this.roster.keys(), ...this.charInfo.keys(), ...Object.keys(this.settings.hpLinks)])];
	}

	getCharacterName(characterId: string): string {
		return this.roster.get(characterId) ?? this.charInfo.get(characterId)?.name ?? characterId;
	}

	/** Порог критического попадания для персонажа (натуральная d20 и выше). */
	getCritThreshold(characterId: string): number {
		const v = this.settings.critRanges?.[characterId];
		return typeof v === "number" && v >= 18 && v <= 20 ? Math.floor(v) : 20;
	}

	/** Установить ручной порог крита: 20 — обычный, 19 — Improved Critical, 18 — Superior Critical. */
	setCritThreshold(characterId: string, threshold: number): void {
		const t = Math.max(18, Math.min(20, Math.floor(threshold)));
		this.settings.critRanges = this.settings.critRanges ?? {};
		if (t === 20) delete this.settings.critRanges[characterId];
		else this.settings.critRanges[characterId] = t;
		void this.saveSettings();
		this.log(`крит: ${this.getCharacterName(characterId)} — порог ${t} (натуральная ${t}–20)`);
	}

	private warnHpOnce(key: string, text: string) {
		if (this.hpWarned.has(key)) return;
		this.hpWarned.add(key);
		if (this.hpWarned.size > 200) this.hpWarned = new Set([...this.hpWarned].slice(-100));
		this.log(text);
	}

	/** Единый формат строки журнала для каждого применённого изменения синхронизации. */
	private logApply(params: {
		characterId: string;
		tokenId?: string;
		field: string;
		before: string;
		after: string;
		source: string;
		requestId?: string;
	}): void {
		const name = this.getCharacterName(params.characterId);
		const tok = params.tokenId ? this.getAtlasTokens().get(params.tokenId) : undefined;
		const tokenLabel = tok?.name
			? `«${tok.name}» [${params.tokenId}]`
			: params.tokenId
				? `[${params.tokenId}]`
				: "—";
		this.log(
			`применено · ${params.field} · персонаж «${name}» [${params.characterId}] → токен ${tokenLabel}: ` +
				`${params.before} → ${params.after} · источник: ${params.source} · ` +
				`requestId: ${params.requestId ?? "—"}`,
		);
	}

	/** Автопривязка: имя персонажа LSS ↔ единственный токен Atlas с тем же именем. */
	private autoLinkCharacter(characterId: string, nameHint?: string) {
		if (!characterId || this.settings.hpLinks[characterId]) return;
		const name = nameHint ?? this.roster.get(characterId) ?? this.charInfo.get(characterId)?.name ?? "";
		if (!name) return;
		const tokens = this.getAtlasTokens();
		if (tokens.size === 0) return;
		const target = normName(name);
		const matches = [...tokens.values()].filter((t) => t.name && normName(t.name) === target);
		if (matches.length !== 1) {
			if (matches.length > 1) {
				this.warnHpOnce(
					`ambig:${characterId}`,
					`hp-связь: ${name} — подходящих токенов ${matches.length}, автопривязка пропущена`,
				);
			}
			return;
		}
		const tok = matches[0];
		if (!tok.id) return;
		const busy = Object.entries(this.settings.hpLinks).find(([cid, l]) => l.tokenId === tok.id && cid !== characterId);
		if (busy) {
			this.warnHpOnce(
				`busy:${characterId}:${tok.id}`,
				`hp-связь: ${name} — токен ${tok.id} уже связан с «${this.getCharacterName(busy[0])}», автопривязка пропущена`,
			);
			return;
		}
		this.settings.hpLinks[characterId] = { tokenId: tok.id, statblockPath: tok.statblockPath };
		void this.saveSettings();
		this.log(
			`hp-связь: ${name} → токен ${tok.name ?? tok.id} [${tok.id}]` +
				`${tok.statblockPath ? ` (${tok.statblockPath})` : ""} — автопривязка`,
		);
	}

	private autoLinkAll() {
		const ids = new Set([...this.roster.keys(), ...this.charInfo.keys()]);
		for (const id of ids) this.autoLinkCharacter(id);
	}

	/** Помечать «сироту»: связь указывает на токен, которого нет на открытых сценах. */
	private checkHpLinkOrphans() {
		const entries = Object.entries(this.settings.hpLinks);
		if (entries.length === 0) return;
		const tokens = this.getAtlasTokens();
		if (tokens.size === 0) return;
		for (const [characterId, link] of entries) {
			if (tokens.has(link.tokenId)) continue;
			this.warnHpOnce(
				`orphan:${characterId}:${link.tokenId}`,
				`hp-связь: ${this.getCharacterName(characterId)} → токен ${link.tokenId} не найден на открытых сценах (сирота)`,
			);
		}
	}

	/** Применить HP из снимка LSS к связанному токену Atlas (только LSS → Atlas). */
	private syncHpFromLss(
		characterId: string,
		meta: { snapshotVersion?: string | null; freshness?: string },
		hp: { current?: number; max?: number; temp?: number } | undefined,
		force = false,
	) {
		const link = this.settings.hpLinks[characterId];
		if (!link) return;
		if (!hp || typeof hp.current !== "number" || typeof hp.max !== "number") return;
		// 0/0 означает, что HP в листе ещё не заданы: не пишем нулевой максимум в токен.
		if (hp.max <= 0) return;
		// Идёт команда Atlas → LSS или ждём решения мастера: не перетираем токен снимком.
		if (link.pending || link.awaitingDecision) return;
		if (meta.freshness && meta.freshness !== "current") {
			this.warnHpOnce(
				`hp-fresh:${characterId}:${meta.snapshotVersion ?? meta.freshness}`,
				`hp: ${this.getCharacterName(characterId)} — снимок ${meta.freshness}, пропуск`,
			);
			return;
		}
		const version = meta.snapshotVersion ?? undefined;
		if (version && link.lastSnapshotVersion) {
			const prev = Date.parse(link.lastSnapshotVersion);
			const cur = Date.parse(version);
			if (!Number.isNaN(prev) && !Number.isNaN(cur) && cur < prev) {
				this.warnHpOnce(
					`hp-old:${characterId}:${version}`,
					`hp: ${this.getCharacterName(characterId)} — устаревший снимок ${version}, пропуск`,
				);
				return;
			}
		}
		// После saved-команды ждём снимок не старше serverVersion из квитанции.
		if (version && link.minSnapshotVersion) {
			const min = Date.parse(link.minSnapshotVersion);
			const cur = Date.parse(version);
			if (!Number.isNaN(min) && !Number.isNaN(cur)) {
				if (cur < min) return;
				link.minSnapshotVersion = undefined;
			}
		}
		const snapHp = {
			current: hp.current,
			max: hp.max,
			temp: typeof hp.temp === "number" && Number.isFinite(hp.temp) ? Math.max(0, Math.floor(hp.temp)) : (link.lastHpTemp ?? 0),
		};
		if (link.localChange) {
			const lc = link.localChange;
			if (lc.current === snapHp.current && lc.max === snapHp.max && lc.temp === snapHp.temp) {
				link.localChange = undefined;
				void this.saveSettings();
			} else {
				// Лист открылся, но его HP не совпадают с изменением из Atlas:
				// не перетираем токен молча, спрашиваем мастера.
				link.localChange = undefined;
				link.awaitingDecision = true;
				void this.saveSettings();
				this.log(
					`hp: ${this.getCharacterName(characterId)} — HP в Atlas (${lc.current}/${lc.max}` +
						`${lc.temp > 0 ? ` · temp ${lc.temp}` : ""}) и LSS (${snapHp.current}/${snapHp.max}` +
						`${snapHp.temp > 0 ? ` · temp ${snapHp.temp}` : ""}) расходятся — спрашиваю мастера`,
				);
				this.queueHpMismatch({
					characterId,
					name: this.getCharacterName(characterId),
					tokenId: link.tokenId,
					lss: snapHp,
					atlas: { current: lc.current, max: lc.max, temp: lc.temp },
					snapshotVersion: meta.snapshotVersion ?? undefined,
					freshness: meta.freshness,
				});
				return;
			}
		}
		if (!this.settings.hpSyncLssToAtlas && !force) {
			// LSS → Atlas выключено: токен не меняем, но базовые значения снимка
			// сохраняем, чтобы независимо работало обратное направление Atlas → LSS.
			let baseChanged = false;
			if (link.lastHpCurrent !== snapHp.current) {
				link.lastHpCurrent = snapHp.current;
				baseChanged = true;
			}
			if (link.lastHpMax !== snapHp.max) {
				link.lastHpMax = snapHp.max;
				baseChanged = true;
			}
			if (link.lastHpTemp !== snapHp.temp) {
				link.lastHpTemp = snapHp.temp;
				baseChanged = true;
			}
			if (version !== undefined && link.lastSnapshotVersion !== version) {
				link.lastSnapshotVersion = version;
				baseChanged = true;
			}
			if (link.minSnapshotVersion) {
				link.minSnapshotVersion = undefined;
				baseChanged = true;
			}
			if (baseChanged) void this.saveSettings();
			return;
		}
		const target = { current: hp.current, max: hp.max };
		for (const { view, store } of this.atlasViews()) {
			const state = store.getState();
			const tok = state.objects?.tokens?.[link.tokenId];
			if (!tok) continue;
			const cur = readAtlasTokenHp(tok);
			const maxOverridden = (tok.overriddenMax ?? []).includes(ATLAS_HP_KEY);
			const same = !!cur && cur.current === target.current && cur.max === target.max && maxOverridden;
			let changed = false;
			const hpChanged = !same;
			if (hpChanged) {
				if (typeof state.updateToken !== "function") {
					this.warnHpOnce(
						`hp-no-update:${link.tokenId}`,
						`hp: ${this.getCharacterName(characterId)} — store.updateToken недоступен`,
					);
					return;
				}
				const patch = buildAtlasHpPatch(tok, target, true);
				// Эхо-щит: фиксируем значение ДО записи в стор, чтобы подписка не приняла
				// собственную запись моста за изменение HP из Atlas.
				link.lastHpCurrent = target.current;
				link.lastHpMax = target.max;
				state.updateToken(link.tokenId, patch as unknown as Record<string, unknown>);
				changed = true;
			} else {
				if (link.lastHpCurrent !== target.current) {
					link.lastHpCurrent = target.current;
					changed = true;
				}
				if (link.lastHpMax !== target.max) {
					link.lastHpMax = target.max;
					changed = true;
				}
			}
			// Временные HP Atlas не хранит; их ведёт Atlas Combat Companion (settings.tempHp).
			let tempChanged = false;
			let prevTemp = this.readCcTemp(view, link.tokenId);
			if (prevTemp === null) prevTemp = link.lastHpTemp ?? 0;
			let nextTemp: number | null = null;
			if (typeof hp.temp === "number" && Number.isFinite(hp.temp)) {
				const temp = Math.max(0, Math.floor(hp.temp));
				const res = this.syncTempHpToCC(view, link.tokenId, temp);
				if (res === "changed") {
					link.lastHpTemp = temp;
					changed = true;
					tempChanged = true;
					nextTemp = temp;
				} else if (res === "same") {
					if (link.lastHpTemp !== temp) {
						link.lastHpTemp = temp;
						changed = true;
					}
				} else {
					this.warnHpOnce(
						"temp-no-cc",
						"hp: временные HP не синхронизируются — Atlas Combat Companion недоступен",
					);
				}
			}
			if (version !== undefined && link.lastSnapshotVersion !== version) {
				link.lastSnapshotVersion = version;
				changed = true;
			}
			if (tok.statblockPath && link.statblockPath !== tok.statblockPath) {
				link.statblockPath = tok.statblockPath;
				changed = true;
			}
			if (changed) void this.saveSettings();
			if (hpChanged || tempChanged) {
				const before =
					`${cur ? `${cur.current}/${cur.max}` : "—"}` +
					(tempChanged ? ` · temp ${prevTemp}` : "");
				const after =
					`${target.current}/${target.max}` +
					(tempChanged ? ` · temp ${nextTemp ?? 0}` : "");
				this.logApply({
					characterId,
					tokenId: link.tokenId,
					field: hpChanged && tempChanged ? "HP и temp HP" : hpChanged ? "HP" : "temp HP",
					before,
					after,
					source: version ? `LSS-снимок v ${version}` : "LSS-снимок",
				});
			}
			return;
		}
		this.warnHpOnce(
			`orphan:${characterId}:${link.tokenId}`,
			`hp-связь: ${this.getCharacterName(characterId)} → токен ${link.tokenId} не найден на открытых сценах (сирота)`,
		);
	}

	// ---- Ячейки заклинаний LSS → Atlas Statblock (cast_level) ----

	private warnSlotOnce(key: string, text: string) {
		if (this.slotWarned.has(key)) return;
		this.slotWarned.add(key);
		if (this.slotWarned.size > 200) this.slotWarned = new Set([...this.slotWarned].slice(-100));
		this.log(text);
	}

	/** Сразу отметить потраченную ячейку/ячейку пакта по spell.payment, не дожидаясь снимка. */
	private async applyCastPaymentToAtlas(characterId: string, castLevel: number, pact: boolean) {
		if (!this.settings.syncSpellSlots) return;
		const link = this.settings.hpLinks[characterId];
		if (!link) return;
		let path = link.statblockPath;
		if (!path) {
			const tok = this.getAtlasTokens().get(link.tokenId);
			if (tok?.statblockPath) {
				path = tok.statblockPath;
				link.statblockPath = path;
				void this.saveSettings();
			}
		}
		if (!path) return;
		let updated = false;
		let rowLabel = "";
		let oldText = "";
		let newText = "";
		await this.queueStatblockWrite(path, async () => {
			const file = this.app.vault.getAbstractFileByPath(path);
			if (!(file instanceof TFile)) return;
			const originalNames = this.captureStatblockTokenNames(path);
			if (originalNames.size > 0) this.protectStatblockTokenNames(path, originalNames);
			await this.app.fileManager.processFrontMatter(file, (fm) => {
				const rows = Array.isArray(fm.cast_level) ? (fm.cast_level as unknown[]) : null;
				if (!rows) return;
				let row: Record<string, unknown> | undefined;
				if (pact) {
					row = rows.find((r) => {
						if (!r || typeof r !== "object") return false;
						return /пакт|pact/i.test(String((r as Record<string, unknown>).name ?? ""));
					}) as Record<string, unknown> | undefined;
				} else {
					row = rows.find((r, idx) => {
						if (!r || typeof r !== "object") return false;
						const rec = r as Record<string, unknown>;
						const m = /(\d+)/.exec(String(rec.name ?? ""));
						return (m ? Number(m[1]) : idx + 1) === castLevel;
					}) as Record<string, unknown> | undefined;
				}
				if (!row) return;
				const max = typeof row.max === "number" && Number.isFinite(row.max) ? row.max : 0;
				const used = typeof row.used === "number" && Number.isFinite(row.used) ? row.used : 0;
				if (max <= 0 || used >= max) return;
				row.used = used + 1;
				updated = true;
				rowLabel = typeof row.name === "string" && row.name.trim() ? row.name.trim() : pact ? "Пакт" : `${castLevel} круг`;
				oldText = `${max - used}/${max}`;
				newText = `${max - used - 1}/${max}`;
			});
		});
		if (updated) {
			this.logApply({
				characterId,
				tokenId: link.tokenId,
				field: "ячейки заклинаний (каст)",
				before: `${rowLabel}: ${oldText}`,
				after: `${rowLabel}: ${newText}`,
				source: "LSS · spell.cast",
			});
		}
	}

	/** Применить потраченные ячейки из снимка LSS к полю cast_level статблока (только LSS → Atlas). */
	private syncSpellSlotsFromLss(
		characterId: string,
		meta: { snapshotVersion?: string | null; freshness?: string },
		spellSlots: LssSpellSlot[] | undefined,
		spellPactSlots: LssSpellSlot[] | undefined,
	) {
		if (!this.settings.syncSpellSlots) return;
		const link = this.settings.hpLinks[characterId];
		if (!link) return;
		if (meta.freshness && meta.freshness !== "current") {
			this.warnSlotOnce(
				`slot-fresh:${characterId}:${meta.snapshotVersion ?? meta.freshness}`,
				`ячейки: ${this.getCharacterName(characterId)} — снимок ${meta.freshness}, пропуск`,
			);
			return;
		}
		const version = meta.snapshotVersion ?? undefined;
		if (version) {
			const prev = this.slotVersions.get(characterId);
			const curTs = Date.parse(version);
			const prevTs = prev ? Date.parse(prev) : NaN;
			if (!Number.isNaN(curTs) && !Number.isNaN(prevTs) && curTs < prevTs) return;
		}
		let path = link.statblockPath;
		if (!path) {
			const tok = this.getAtlasTokens().get(link.tokenId);
			if (tok?.statblockPath) {
				path = tok.statblockPath;
				link.statblockPath = path;
				void this.saveSettings();
			}
		}
		if (!path) return;

		const levels = new Map<number, { amount: number; used: number }>();
		if (Array.isArray(spellSlots)) {
			spellSlots.forEach((slot, index) => {
				if (!slot) return;
				const amount = Number(slot.amount);
				const filled = Number(slot.filled);
				if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(filled)) return;
				const rawLevel = Number(slot.level);
				const level =
					Number.isInteger(rawLevel) && rawLevel >= 1 && rawLevel <= 9
						? rawLevel
						: index + 1;
				if (level < 1 || level > 9) return;
				const used = Math.max(0, Math.min(amount, amount - filled));
				levels.set(level, { amount, used });
			});
		}
		let pact: { amount: number; used: number } | undefined;
		if (Array.isArray(spellPactSlots)) {
			let amount = 0;
			let filled = 0;
			for (const slot of spellPactSlots) {
				if (!slot) continue;
				const a = Number(slot.amount);
				const f = Number(slot.filled);
				if (!Number.isFinite(a) || a <= 0 || !Number.isFinite(f)) continue;
				amount += a;
				filled += f;
			}
			if (amount > 0) {
				pact = { amount, used: Math.max(0, Math.min(amount, amount - filled)) };
			}
		}
		if (levels.size === 0 && !pact) return;

		const signature = JSON.stringify({
			levels: [...levels.entries()]
				.sort((a, b) => a[0] - b[0])
				.map(([level, v]) => [level, v.used]),
			pact: pact ? [pact.used] : null,
		});
		const sigKey = `${characterId}:${path}`;
		if (this.slotSignatures.get(sigKey) === signature) {
			if (version) this.slotVersions.set(characterId, version);
			return;
		}
		this.slotWritePending.set(characterId, {
			characterId,
			name: this.getCharacterName(characterId),
			path,
			levels,
			pact,
			version,
			signature,
			sigKey,
		});
		void this.drainSpellSlotWrites(characterId);
	}

	private async drainSpellSlotWrites(characterId: string) {
		if (this.slotWriteRunning.has(characterId)) return;
		this.slotWriteRunning.add(characterId);
		try {
			while (this.slotWritePending.has(characterId)) {
				const job = this.slotWritePending.get(characterId);
				this.slotWritePending.delete(characterId);
				if (!job) continue;
				try {
					await this.applySpellSlotWrite(job);
				} catch (e) {
					this.warnSlotOnce(
						`slot-write-err:${job.path}:${String(e)}`,
						`ячейки: ошибка записи ${job.path}: ${String(e)}`,
					);
				}
			}
		} finally {
			this.slotWriteRunning.delete(characterId);
		}
	}

	/** Имена токенов, привязанных к статблоку на открытых сценах. */
	private captureStatblockTokenNames(path: string): Map<string, string> {
		const out = new Map<string, string>();
		const stores = new Set<AtlasViewStore>();
		for (const { store } of this.atlasViews()) stores.add(store);
		for (const store of stores) {
			const tokens = store.getState().objects?.tokens;
			if (!tokens) continue;
			for (const [tokenId, tok] of Object.entries(tokens)) {
				if (!tok || tok.statblockPath !== path) continue;
				if (typeof tok.name === "string" && tok.name.length > 0 && !out.has(tokenId)) {
					out.set(tokenId, tok.name);
				}
			}
		}
		return out;
	}

	/** Временно вернуть имена токенов, если синхронизация статблока Atlas их перезаписала. */
	private protectStatblockTokenNames(path: string, originalNames: Map<string, string>) {
		const restore = () => {
			const stores = new Set<AtlasViewStore>();
			for (const { store } of this.atlasViews()) stores.add(store);
			for (const store of stores) {
				const state = store.getState();
				const tokens = state.objects?.tokens;
				if (!tokens || typeof state.updateToken !== "function") continue;
				for (const [tokenId, original] of originalNames) {
					const tok = tokens[tokenId];
					if (!tok || tok.statblockPath !== path) continue;
					if (typeof tok.name === "string" && tok.name !== original) {
						state.updateToken(tokenId, { name: original });
					}
				}
			}
		};
		const unsubs: Array<() => void> = [];
		const stores = new Set<AtlasViewStore>();
		for (const { store } of this.atlasViews()) stores.add(store);
		for (const store of stores) {
			if (typeof store.subscribe !== "function") continue;
			const unsub = store.subscribe(() => {
				// Не вызываем updateToken прямо внутри listener: даём стору завершить уведомление.
				window.setTimeout(restore, 0);
			});
			if (typeof unsub === "function") unsubs.push(unsub);
		}
		const timers: number[] = [];
		const cleanup = () => {
			for (const t of timers) window.clearTimeout(t);
			for (const unsub of unsubs) {
				try {
					unsub();
				} catch {
					/* ignore */
				}
			}
			this.slotNameGuards.delete(cleanup);
		};
		this.slotNameGuards.add(cleanup);
		// Atlas читает статблок и обновляет токены асинхронно — проверяем несколько раз.
		for (const delay of [50, 200, 500, 1000, 1800, 2500, 3500]) {
			timers.push(window.setTimeout(restore, delay));
		}
		timers.push(window.setTimeout(cleanup, 4200));
	}

	private queueStatblockWrite(path: string, fn: () => Promise<void>): Promise<void> {
		const prev = this.statblockChains.get(path) ?? Promise.resolve();
		const next = prev.catch(() => {}).then(fn);
		this.statblockChains.set(path, next.catch(() => {}));
		return next;
	}

	private async applySpellSlotWrite(job: SpellSlotSyncJob) {
		let changed = false;
		let applied = false;
		const changes: Array<{ label: string; before: string; after: string }> = [];
		const warnings: string[] = [];
		await this.queueStatblockWrite(job.path, async () => {
			const file = this.app.vault.getAbstractFileByPath(job.path);
			if (!(file instanceof TFile)) {
				this.warnSlotOnce(`slot-missing:${job.path}`, `ячейки: статблок не найден — ${job.path}`);
				return;
			}
			// AtlasVTT пересинхронизирует связанный токен при любом изменении заметки статблока
			// и перезаписывает имя токена значением name/display-name статблока. Запоминаем текущие
			// имена и возвращаем их после записи, чтобы cast_level не переименовывал токены.
			const originalNames = this.captureStatblockTokenNames(job.path);
			if (originalNames.size > 0) this.protectStatblockTokenNames(job.path, originalNames);
			await this.app.fileManager.processFrontMatter(file, (fm) => {
			const rows = Array.isArray(fm.cast_level) ? (fm.cast_level as unknown[]) : null;
			if (!rows) {
				warnings.push("в статблоке нет поля cast_level");
				return;
			}
			const byLevel = new Map<number, Record<string, unknown>>();
			let pactRow: Record<string, unknown> | undefined;
			rows.forEach((raw, index) => {
				if (!raw || typeof raw !== "object") return;
				const row = raw as Record<string, unknown>;
				const rowName = typeof row.name === "string" ? row.name : "";
				if (/пакт|pact/i.test(rowName)) {
					if (!pactRow) pactRow = row;
					return;
				}
				const m = /(\d+)/.exec(rowName);
				const level = m ? Number(m[1]) : index + 1;
				if (!byLevel.has(level)) byLevel.set(level, row);
			});
			for (const [level, target] of job.levels) {
				const row = byLevel.get(level);
				if (!row) {
					warnings.push(`нет строки для ${level} круга`);
					continue;
				}
				const label =
					typeof row.name === "string" && row.name.trim() ? row.name.trim() : `${level} круг`;
				const max = typeof row.max === "number" && Number.isFinite(row.max) ? row.max : 0;
				if (max <= 0) {
					warnings.push(`${label}: max=0, пропуск`);
					continue;
				}
				const used = Math.max(0, Math.min(max, target.used));
				const oldUsed =
					typeof row.used === "number" && Number.isFinite(row.used) ? row.used : 0;
				if (oldUsed !== used) {
					row.used = used;
					changed = true;
					changes.push({
						label,
						before: `${max - oldUsed}/${max}`,
						after: `${max - used}/${max}`,
					});
				}
			}
			if (job.pact) {
				if (!pactRow) {
					warnings.push("ячейки пакта: в cast_level нет строки «Пакт»");
				} else {
					const row = pactRow;
					const label =
						typeof row.name === "string" && row.name.trim() ? row.name.trim() : "Пакт";
					const max = typeof row.max === "number" && Number.isFinite(row.max) ? row.max : 0;
					if (max <= 0) {
						warnings.push(`${label}: max=0, пропуск`);
					} else {
						const used = Math.max(0, Math.min(max, job.pact.used));
						const oldUsed =
							typeof row.used === "number" && Number.isFinite(row.used) ? row.used : 0;
						if (oldUsed !== used) {
							row.used = used;
							changed = true;
							changes.push({
								label,
								before: `${max - oldUsed}/${max}`,
								after: `${max - used}/${max}`,
							});
						}
					}
				}
			}
			});
			applied = true;
		});
		if (!applied) return;
		for (const w of warnings) {
			this.warnSlotOnce(`slot-warn:${job.characterId}:${job.path}:${w}`, `ячейки: ${job.name} — ${w}`);
		}
		if (job.version) this.slotVersions.set(job.characterId, job.version);
		this.slotSignatures.set(job.sigKey, job.signature);
		if (changed && changes.length > 0) {
			const link = this.settings.hpLinks[job.characterId];
			this.logApply({
				characterId: job.characterId,
				tokenId: link?.tokenId,
				field: "ячейки заклинаний",
				before: changes.map((c) => `${c.label}: ${c.before}`).join("; "),
				after: changes.map((c) => `${c.label}: ${c.after}`).join("; "),
				source: job.version ? `LSS-снимок v ${job.version}` : "LSS-снимок",
			});
		}
	}

	// ---- Карточка персонажа и портрет LSS → Atlas ----

	private warnSheetOnce(key: string, text: string) {
		if (this.sheetWarned.has(key)) return;
		this.sheetWarned.add(key);
		if (this.sheetWarned.size > 200) this.sheetWarned = new Set([...this.sheetWarned].slice(-100));
		this.log(text);
	}

	private warnAvatarOnce(key: string, text: string) {
		if (this.avatarWarned.has(key)) return;
		this.avatarWarned.add(key);
		if (this.avatarWarned.size > 200) this.avatarWarned = new Set([...this.avatarWarned].slice(-100));
		this.log(text);
	}

	private formatSheetValue(value: unknown): string {
		if (value === undefined || value === null) return "—";
		if (typeof value === "string") return value;
		return JSON.stringify(value);
	}

	private buildSheetFields(snap: LssSnapshot | undefined): Record<string, unknown> {
		return buildSheetFieldsFromSnapshot(snap as unknown as Parameters<typeof buildSheetFieldsFromSnapshot>[0]);
	}

	private syncSheetDataFromLss(
		characterId: string,
		meta: { snapshotVersion?: string | null; freshness?: string },
		snap: LssSnapshot | undefined,
	) {
		const link = this.settings.hpLinks[characterId];
		if (!link) return;
		if (!this.getLinkSync(characterId, "sheet")) return;
		if (meta.freshness && meta.freshness !== "current") return;
		const version = meta.snapshotVersion ?? undefined;
		if (version) {
			const prev = this.sheetVersions.get(characterId);
			const cur = Date.parse(version);
			const old = prev ? Date.parse(prev) : NaN;
			if (!Number.isNaN(cur) && !Number.isNaN(old) && cur < old) return;
		}
		let path = link.statblockPath;
		if (!path) {
			const tok = this.getAtlasTokens().get(link.tokenId);
			if (tok?.statblockPath) {
				path = tok.statblockPath;
				link.statblockPath = path;
				void this.saveSettings();
			}
		}
		if (!path) return;
		const fields = this.buildSheetFields(snap);
		if (Object.keys(fields).length === 0) return;
		const signature = JSON.stringify(fields);
		const sigKey = `${characterId}:${path}`;
		if (this.sheetSignatures.get(sigKey) === signature) {
			if (version) this.sheetVersions.set(characterId, version);
			return;
		}
		void this.applySheetDataWrite({
			characterId,
			name: this.getCharacterName(characterId),
			path,
			fields,
			version,
			signature,
			sigKey,
		});
	}

	private async applySheetDataWrite(job: SheetDataSyncJob) {
		let applied = false;
		const changes: Array<{ key: string; before: string; after: string }> = [];
		try {
			await this.queueStatblockWrite(job.path, async () => {
				const file = this.app.vault.getAbstractFileByPath(job.path);
				if (!(file instanceof TFile)) {
					this.warnSheetOnce(`sheet-missing:${job.path}`, `карточка: статблок не найден — ${job.path}`);
					return;
				}
				const originalNames = this.captureStatblockTokenNames(job.path);
				if (originalNames.size > 0) this.protectStatblockTokenNames(job.path, originalNames);
				await this.app.fileManager.processFrontMatter(file, (fm) => {
					for (const [key, value] of Object.entries(job.fields)) {
						const before = fm[key];
						if (JSON.stringify(before) === JSON.stringify(value)) continue;
						fm[key] = value;
						changes.push({
							key,
							before: this.formatSheetValue(before),
							after: this.formatSheetValue(value),
						});
					}
				});
				applied = true;
			});
		} catch (e) {
			this.warnSheetOnce(
				`sheet-write-err:${job.path}:${String(e)}`,
				`карточка: ошибка записи ${job.path}: ${String(e)}`,
			);
			return;
		}
		if (!applied) return;
		if (job.version) this.sheetVersions.set(job.characterId, job.version);
		this.sheetSignatures.set(job.sigKey, job.signature);
		if (job.sigKey.startsWith("res:")) {
			this.resourceSignatures.set(job.sigKey, job.signature);
			if (job.version) this.resourceVersions.set(job.characterId, job.version);
		}
		if (changes.length > 0) {
			const tokenId = this.settings.hpLinks[job.characterId]?.tokenId;
			this.logApply({
				characterId: job.characterId,
				tokenId,
				field: job.fieldLabel ?? "карточка персонажа",
				before: changes.map((c) => `${c.key}: ${c.before}`).join("; "),
				after: changes.map((c) => `${c.key}: ${c.after}`).join("; "),
				source: job.version ? `LSS-снимок v ${job.version}` : "LSS-снимок",
			});
		}
	}

	private async decodeAvatar(avatar: string): Promise<ArrayBuffer | null> {
		const dataUrl = /^data:image\/[a-z0-9.+-]+;base64,(.+)$/is.exec(avatar);
		let base64 = dataUrl?.[1];
		if (!base64 && !/^https?:\/\//i.test(avatar)) {
			const clean = avatar.replace(/\s+/g, "");
			if (clean.length > 64 && /^[A-Za-z0-9+/]+={0,2}$/.test(clean)) base64 = clean;
		}
		if (base64) {
			const buf = Buffer.from(base64.replace(/\s+/g, ""), "base64");
			if (buf.length === 0) return null;
			return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
		}
		if (/^https?:\/\//i.test(avatar)) {
			const res = await requestUrl({ url: avatar, method: "GET" });
			if (res.status < 300 && res.arrayBuffer) return res.arrayBuffer;
		}
		return null;
	}

	getLinkSync(characterId: string, key: "resources" | "coins" | "sheet" | "portrait"): boolean {
		const link = this.settings.hpLinks[characterId];
		if (!link) return false;
		if (key === "resources") return link.syncResources ?? this.settings.syncResources;
		if (key === "coins") return link.syncCoins ?? this.settings.syncResources;
		if (key === "sheet") return link.syncSheetData ?? this.settings.syncSheetData;
		return link.syncPortrait ?? this.settings.syncPortrait;
	}

	setLinkSync(characterId: string, key: "resources" | "coins" | "sheet" | "portrait", value: boolean): void {
		const link = this.settings.hpLinks[characterId];
		if (!link) return;
		if (key === "resources") link.syncResources = value;
		else if (key === "coins") link.syncCoins = value;
		else if (key === "sheet") link.syncSheetData = value;
		else link.syncPortrait = value;
		void this.saveSettings();
		this.log(`синхронизация «${this.getCharacterName(characterId)}»: ${key} ${value ? "включена" : "выключена"}`);
	}

	private async syncPortraitFromLss(
		characterId: string,
		meta: { snapshotVersion?: string | null; freshness?: string },
		snap: LssSnapshot | undefined,
	) {
		const link = this.settings.hpLinks[characterId];
		if (!link) return;
		if (!this.getLinkSync(characterId, "portrait")) return;
		if (meta.freshness && meta.freshness !== "current") return;
		const avatar = typeof snap?.avatar === "string" ? snap.avatar.trim() : "";
		if (!avatar) return;
		if (this.portraitBusy.has(characterId)) return;
		this.portraitBusy.add(characterId);
		try {
			const sig = fingerprintString(avatar);
			const path = `lss-atlas-bridge/avatars/${characterId}-${sig}.jpg`;
			const existing = this.app.vault.getAbstractFileByPath(path);
			if (!(existing instanceof TFile)) {
				const data = await this.decodeAvatar(avatar);
				if (!data) {
					this.warnAvatarOnce(
						`avatar-decode:${characterId}`,
						`портрет: не удалось прочитать изображение LSS для ${this.getCharacterName(characterId)}`,
					);
					return;
				}
				const folder = "lss-atlas-bridge/avatars";
				if (!(await this.app.vault.adapter.exists(folder))) {
					try {
						await this.app.vault.createFolder(folder);
					} catch {
						/* уже создана */
					}
				}
				await this.app.vault.createBinary(path, data);
			}
			const ctx = this.findAtlasTokenContext(link.tokenId);
			if (!ctx) return;
			if (ctx.token.imagePath !== path) {
				const state = ctx.store.getState();
				if (typeof state.updateToken === "function") {
					const before = ctx.token.imagePath ?? "—";
					state.updateToken(link.tokenId, { imagePath: path });
					this.logApply({
						characterId,
						tokenId: link.tokenId,
						field: "портрет",
						before,
						after: path,
						source: meta.snapshotVersion ? `LSS-снимок v ${meta.snapshotVersion}` : "LSS-снимок",
					});
				}
			}
		} catch (e) {
			this.warnAvatarOnce(
				`avatar-err:${characterId}:${String(e)}`,
				`портрет: ошибка синхронизации ${this.getCharacterName(characterId)}: ${String(e)}`,
			);
		} finally {
			this.portraitBusy.delete(characterId);
		}
	}

	// ---- Пользовательские ресурсы LSS ↔ счётчики lss_resources ----

	private syncResourcesFromLss(
		characterId: string,
		meta: { snapshotVersion?: string | null; freshness?: string },
		snap: LssSnapshot | undefined,
	) {
		const link = this.settings.hpLinks[characterId];
		if (!link) return;
		const resourcesEnabled = this.getLinkSync(characterId, "resources");
		const coinsEnabled = this.getLinkSync(characterId, "coins");
		if (!resourcesEnabled && !coinsEnabled) return;
		if (meta.freshness && meta.freshness !== "current") return;
		const hasResources = resourcesEnabled && Array.isArray(snap?.resources);
		const coinsText = coinsEnabled ? this.formatLssCoins(snap?.coins) : null;
		if (!hasResources && coinsText === null) return;
		const version = meta.snapshotVersion ?? undefined;
		if (version) {
			const prev = this.resourceVersions.get(characterId);
			const cur = Date.parse(version);
			const old = prev ? Date.parse(prev) : NaN;
			if (!Number.isNaN(cur) && !Number.isNaN(old) && cur < old) return;
		}
		let path = link.statblockPath;
		if (!path) {
			const tok = this.getAtlasTokens().get(link.tokenId);
			if (tok?.statblockPath) {
				path = tok.statblockPath;
				link.statblockPath = path;
				void this.saveSettings();
			}
		}
		if (!path) return;
		const parsed = hasResources
			? snap!.resources!.map((r) => {
					if (!r || (!r.id && !r.name)) return null;
					const rawMax = Number(r.max);
					const max = Number.isFinite(rawMax) && rawMax > 0 ? Math.trunc(rawMax) : null;
					const rawCur = Number(r.current);
					const current = Number.isFinite(rawCur) ? Math.trunc(rawCur) : (max ?? 0);
					const clamped = max !== null ? Math.max(0, Math.min(max, current)) : Math.max(0, current);
					return { id: r.id ?? String(r.name), name: r.name ?? String(r.id), current: clamped, max };
				}).filter((x): x is { id: string; name: string; current: number; max: number | null } => !!x)
			: [];
		if (hasResources && JSON.stringify(link.lastResources ?? []) !== JSON.stringify(parsed)) {
			link.lastResources = parsed;
			void this.saveSettings();
		}
		const rows = parsed
			.filter((r) => r.max !== null && r.max > 0)
			.map((r) => ({ name: r.name, max: r.max as number, used: (r.max as number) - r.current }));
		const fields: Record<string, unknown> = {};
		if (hasResources) fields.lss_resources = rows;
		if (coinsText !== null) fields.lss_coins = coinsText;
		if (Object.keys(fields).length === 0) return;
		const signature = JSON.stringify(fields);
		const sigKey = `res:${characterId}:${path}`;
		if (this.resourceSignatures.get(sigKey) === signature) {
			if (version) this.resourceVersions.set(characterId, version);
			return;
		}
		void this.applySheetDataWrite({
			characterId,
			name: this.getCharacterName(characterId),
			path,
			fields,
			version,
			signature,
			sigKey,
			fieldLabel:
				hasResources && coinsText !== null
					? "ресурсы и монеты"
					: coinsText !== null
						? "монеты"
						: "ресурсы",
		});
	}

	/** Строка монет из снимка LSS: «1 зм, 25 см, 13 мм». */
	private formatLssCoins(coins: LssSnapshot["coins"]): string | null {
		return formatCoins(coins as Record<string, number> | undefined | null);
	}

	/** Изменение lss_resources в статблоке (клик в Atlas) → команды LSS. */
	private onStatblockMetadataChanged(path: string, frontmatter: Record<string, unknown>) {
		const rawRows = frontmatter?.lss_resources;
		if (!Array.isArray(rawRows)) return;
		for (const [characterId, link] of Object.entries(this.settings.hpLinks)) {
			if (link.statblockPath !== path || !link.lastResources) continue;
			if (!this.getLinkSync(characterId, "resources")) continue;
			let changed = false;
			for (const row of rawRows) {
				if (!row || typeof row !== "object") continue;
				const rec = row as Record<string, unknown>;
				const name = typeof rec.name === "string" ? rec.name.trim() : "";
				const max = Number(rec.max);
				const used = Number(rec.used);
				if (!name || !Number.isFinite(max) || max <= 0 || !Number.isFinite(used)) continue;
				const res = link.lastResources.find((r) => r.name.trim().toLowerCase() === name.toLowerCase());
				if (!res) continue;
				const oldCurrent = res.current;
				const plan = planResourceChange({ oldCurrent, oldMax: res.max, max, used });
				if (!plan) continue;
				res.current = plan.current;
				res.max = plan.max;
				changed = true;
				if (!plan.action) continue;
				const action =
					plan.action === "reset"
						? { type: "resource.current.reset", resourceId: res.id }
						: { type: "resource.current.adjust", resourceId: res.id, delta: plan.delta };
				void this.sendResourceCommand(characterId, link, res, action, oldCurrent, plan.current);
			}
			if (changed) void this.saveSettings();
		}
	}

	private async sendResourceCommand(
		characterId: string,
		link: HpLink,
		resource: { id: string; name: string; current: number; max: number | null },
		action: Record<string, unknown>,
		oldCurrent: number,
		newCurrent: number,
	) {
		const creds = this.hpCommandCreds();
		if (!creds) return;
		const requestId = `res-${crypto.randomUUID()}`;
		try {
			const res = await requestUrl({
				url: `${API_BASE}/character-api/v1/rooms/${creds.roomId}/characters/${characterId}/commands`,
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${creds.token}`,
				},
				body: JSON.stringify({ requestId, action }),
			});
			let phase = String(res.status);
			let code = "";
			try {
				const rec = JSON.parse(res.text) as { phase?: string; code?: string };
				phase = rec.phase ?? phase;
				code = rec.code ?? "";
			} catch { /* ignore */ }
			if (res.status >= 300 || phase === "rejected") {
				this.log(
					`ресурс ← Atlas: ${this.getCharacterName(characterId)} — ${resource.name}: отклонено` +
						`${code ? ` (${code})` : ""} · requestId: ${requestId}`,
				);
				return;
			}
			this.logApply({
				characterId,
				tokenId: link.tokenId,
				field: `ресурс ${resource.name}`,
				before: `${oldCurrent}/${resource.max ?? "?"}`,
				after: `${newCurrent}/${resource.max ?? "?"}`,
				source: "Atlas → LSS",
				requestId,
			});
		} catch (e) {
			this.log(`ресурс ← Atlas: ошибка сети — ${String(e)}`);
		}
	}

	// ---- Состояния (conditions) и истощение: маппинг и синхронизация ----

	/** Проверка, является ли строка допустимым кодом состояния LSS. */
	isLssConditionCode(code: string): boolean {
		return LSS_CONDITION_SET.has(code);
	}

	/** Допустимый код в ручной карте соответствий: состояние LSS или специальное "exhaustion". */
	isSupportedConditionMapCode(code: string): boolean {
		return LSS_CONDITION_SET.has(code) || code === "exhaustion";
	}

	private atlasConditionToLss(atlasId: string): string | null {
		const override = this.settings.conditionMap?.[atlasId];
		if (override && LSS_CONDITION_SET.has(override)) return override;
		if (atlasId.startsWith("dnd5e-")) {
			const code = atlasId.slice("dnd5e-".length);
			if (LSS_CONDITION_SET.has(code)) return code;
		}
		return null;
	}

	private lssConditionToAtlasId(code: string): string | null {
		if (!LSS_CONDITION_SET.has(code)) return null;
		const map = this.settings.conditionMap ?? {};
		for (const [atlasId, mapped] of Object.entries(map)) {
			if (mapped === code) return atlasId;
		}
		return `dnd5e-${code}`;
	}

	private atlasExhaustionId(): string {
		const map = this.settings.conditionMap ?? {};
		for (const [atlasId, mapped] of Object.entries(map)) {
			if (mapped === "exhaustion") return atlasId;
		}
		return ATLAS_EXHAUSTION_ID;
	}

	private isAtlasExhaustionId(id: string): boolean {
		return id === ATLAS_EXHAUSTION_ID || id === "exhaustion" || id === this.atlasExhaustionId();
	}

	/** Уровень истощения из токена Atlas (conditionValues, по умолчанию 1 при наличии состояния). */
	private readAtlasExhaustion(token: AtlasToken | undefined): number {
		if (!token) return 0;
		const exId = (token.conditions ?? []).find((id) => this.isAtlasExhaustionId(id));
		if (!exId) return 0;
		const raw = Number(token.conditionValues?.[exId]);
		if (!Number.isFinite(raw)) return 1;
		return Math.max(0, Math.min(6, Math.floor(raw)));
	}

	private clampExhaustion(value: number): number {
		return Math.max(0, Math.min(6, Math.floor(value)));
	}

	private atlasConditionsToLssCodes(ids: string[] | undefined): string[] {
		const out = new Set<string>();
		for (const id of ids ?? []) {
			const code = this.atlasConditionToLss(id);
			if (code) out.add(code);
		}
		return [...out].sort();
	}

	private sameCodeList(a: string[] | undefined, b: string[] | undefined): boolean {
		const aa = [...new Set(a ?? [])].sort();
		const bb = [...new Set(b ?? [])].sort();
		return aa.length === bb.length && aa.every((x, i) => x === bb[i]);
	}

	/** Собрать патч conditions/conditionValues токена: неуправляемые Atlas-условия сохраняются. */
	private buildAtlasConditionsPatch(
		token: AtlasToken,
		lssCodes: string[],
		exhaustion?: number,
	): Record<string, unknown> | null {
		const current = token.conditions ?? [];
		const mappedIds = new Set<string>();
		for (const code of lssCodes) {
			const id = this.lssConditionToAtlasId(code);
			if (id) mappedIds.add(id);
		}
		const manageExhaustion = typeof exhaustion === "number" && Number.isFinite(exhaustion);
		const unmapped = current.filter(
			(id) => !this.atlasConditionToLss(id) && !(manageExhaustion && this.isAtlasExhaustionId(id)),
		);
		const desired = new Set<string>([...unmapped, ...mappedIds]);
		const currentValues = token.conditionValues ?? {};
		let valuesChanged = false;
		const nextValues: Record<string, number | undefined> = { ...currentValues };

		if (manageExhaustion) {
			const level = this.clampExhaustion(exhaustion as number);
			const exId = this.atlasExhaustionId();
			if (level > 0) {
				desired.add(exId);
				const prevValue = token.conditionValues?.[exId] ?? (current.includes(exId) ? 1 : undefined);
				if (prevValue !== level) valuesChanged = true;
				nextValues[exId] = level;
			} else {
				desired.delete(exId);
				if (current.includes(exId) || exId in currentValues) valuesChanged = true;
				delete nextValues[exId];
			}
		}

		const currentSet = new Set(current);
		const conditionsChanged = !(
			desired.size === currentSet.size && [...desired].every((id) => currentSet.has(id))
		);
		if (!conditionsChanged && !valuesChanged) return null;
		const patch: Record<string, unknown> = {};
		if (conditionsChanged) patch.conditions = [...desired];
		if (valuesChanged) patch.conditionValues = nextValues;
		return patch;
	}

	/** Записать условия/истощение токена по данным LSS (эхо-щит: last* ставим до записи). */
	private applyConditionsToToken(link: HpLink, lssCodes: string[], exhaustion?: number): boolean {
		const ctx = this.findAtlasTokenContext(link.tokenId);
		if (!ctx) return false;
		const state = ctx.store.getState();
		if (typeof state.updateToken !== "function") return false;
		const patch = this.buildAtlasConditionsPatch(ctx.token, lssCodes, exhaustion);
		link.lastConditions = [...new Set(lssCodes)].sort();
		if (typeof exhaustion === "number" && Number.isFinite(exhaustion)) {
			link.lastExhaustion = this.clampExhaustion(exhaustion);
		}
		if (!patch) return false;
		state.updateToken(link.tokenId, patch);
		return true;
	}

	private applyConditionResult(link: HpLink, code: string, active: boolean) {
		const set = new Set(link.lastConditions ?? []);
		if (active) set.add(code);
		else set.delete(code);
		link.lastConditions = [...set].sort();
	}

	/** LSS → Atlas: применить состояния и истощение из снимка к связанному токену. */
	private syncConditionsFromLss(
		characterId: string,
		meta: { snapshotVersion?: string | null; freshness?: string },
		statuses: Array<{ kind?: string; id?: string; name?: string; locked?: boolean }> | undefined,
		exhaustion?: number,
	) {
		if (!this.settings.syncConditions) return;
		const link = this.settings.hpLinks[characterId];
		if (!link) return;
		if (link.pending?.kind === "condition" || link.pending?.kind === "exhaustion") return;
		if (!Array.isArray(statuses)) return;
		if (meta.freshness && meta.freshness !== "current") return;
		const version = meta.snapshotVersion ?? undefined;
		if (version && link.lastConditionsVersion) {
			const prev = Date.parse(link.lastConditionsVersion);
			const cur = Date.parse(version);
			if (!Number.isNaN(prev) && !Number.isNaN(cur) && cur < prev) return;
		}
		const lssCodes = [
			...new Set(
				statuses
					.filter((s) => s && s.kind === "condition" && typeof s.id === "string" && LSS_CONDITION_SET.has(s.id))
					.map((s) => s.id as string),
			),
		].sort();
		const hasExhaustion = typeof exhaustion === "number" && Number.isFinite(exhaustion);
		const lssExhaustion = hasExhaustion ? this.clampExhaustion(exhaustion as number) : undefined;

		if (link.localConditions) {
			if (this.sameCodeList(link.localConditions, lssCodes)) {
				link.localConditions = undefined;
				void this.saveSettings();
			} else {
				// Лист открылся/изменился: не перетираем токен, а досылаем изменения в LSS.
				link.localConditions = undefined;
				void this.saveSettings();
				this.log(`состояния: ${this.getCharacterName(characterId)} — лист доступен, досылаю состояния в LSS`);
				this.scheduleAtlasHpCheck(characterId, 150);
				return;
			}
		}

		if (lssExhaustion !== undefined && link.localExhaustion !== undefined) {
			if (link.localExhaustion === lssExhaustion) {
				link.localExhaustion = undefined;
				void this.saveSettings();
			} else {
				link.localExhaustion = undefined;
				void this.saveSettings();
				this.log(`истощение: ${this.getCharacterName(characterId)} — лист доступен, досылаю уровень в LSS`);
				this.scheduleAtlasHpCheck(characterId, 150);
				return;
			}
		}

		const ctx = this.findAtlasTokenContext(link.tokenId);
		if (!ctx) return;
		const prevConditions = link.lastConditions;
		const prevExhaustion = link.lastExhaustion;
		const prevVersion = link.lastConditionsVersion;
		const patch = this.buildAtlasConditionsPatch(ctx.token, lssCodes, lssExhaustion);
		// Эхо-щит: фиксируем состояние до записи в стор.
		link.lastConditions = lssCodes;
		if (lssExhaustion !== undefined) link.lastExhaustion = lssExhaustion;
		if (version) link.lastConditionsVersion = version;
		if (patch) {
			const beforeConditions = this.atlasConditionsToLssCodes(ctx.token.conditions);
			const beforeExhaustion = this.readAtlasExhaustion(ctx.token);
			ctx.store.getState().updateToken?.(link.tokenId, patch);
			const beforeText =
				`состояния: ${beforeConditions.length ? beforeConditions.join(", ") : "—"}` +
				(lssExhaustion !== undefined ? ` · истощение ${beforeExhaustion}` : "");
			const afterText =
				`состояния: ${lssCodes.length ? lssCodes.join(", ") : "—"}` +
				(lssExhaustion !== undefined ? ` · истощение ${lssExhaustion}` : "");
			this.logApply({
				characterId,
				tokenId: link.tokenId,
				field: "состояния",
				before: beforeText,
				after: afterText,
				source: version ? `LSS-снимок v ${version}` : "LSS-снимок",
			});
		}
		if (
			!this.sameCodeList(prevConditions, lssCodes) ||
			prevExhaustion !== link.lastExhaustion ||
			prevVersion !== link.lastConditionsVersion
		) {
			void this.saveSettings();
		}
	}

	/** Atlas → LSS: отправить разницу состояний командами condition.add/remove. */
	private async evaluateConditionsToLss(characterId: string) {
		if (!this.settings.syncConditions) return;
		if (!this.connected) return;
		if (!this.hpCommandCreds()) return;
		const link = this.settings.hpLinks[characterId];
		if (!link || link.pending || link.awaitingDecision) return;
		const ctx = this.findAtlasTokenContext(link.tokenId);
		if (!ctx) return;
		if (!link.lastConditions) return;
		const atlasCodes = this.atlasConditionsToLssCodes(ctx.token.conditions);
		if (link.localConditions) {
			if (!this.sameCodeList(link.localConditions, atlasCodes)) {
				link.localConditions = atlasCodes;
				void this.saveSettings();
			}
			return;
		}
		const lss = new Set(link.lastConditions);
		const atlas = new Set(atlasCodes);
		const toRemove = [...lss].filter((c) => !atlas.has(c)).sort();
		const toAdd = [...atlas].filter((c) => !lss.has(c)).sort();
		if (toRemove.length === 0 && toAdd.length === 0) return;
		if (toRemove.length > 0) {
			const code = toRemove[0];
			this.sendHpCommand(
				characterId,
				link,
				{ type: "condition.remove", condition: code },
				"condition",
				{ condition: { code, active: false }, baseVersion: link.lastConditionsVersion },
			);
			return;
		}
		const code = toAdd[0];
		this.sendHpCommand(
			characterId,
			link,
			{ type: "condition.add", condition: code },
			"condition",
			{ condition: { code, active: true }, baseVersion: link.lastConditionsVersion },
		);
	}

	/** Atlas → LSS: синхронизировать уровень истощения командой exhaustion.set. */
	private async evaluateExhaustionToLss(characterId: string) {
		if (!this.settings.syncConditions) return;
		if (!this.connected) return;
		if (!this.hpCommandCreds()) return;
		const link = this.settings.hpLinks[characterId];
		if (!link || link.pending || link.awaitingDecision) return;
		if (typeof link.lastExhaustion !== "number") return;
		const ctx = this.findAtlasTokenContext(link.tokenId);
		if (!ctx) return;
		const atlasLevel = this.readAtlasExhaustion(ctx.token);
		if (link.localExhaustion !== undefined) {
			if (link.localExhaustion !== atlasLevel) {
				link.localExhaustion = atlasLevel;
				void this.saveSettings();
			}
			return;
		}
		if (atlasLevel === link.lastExhaustion) return;
		this.sendHpCommand(
			characterId,
			link,
			{ type: "exhaustion.set", value: atlasLevel },
			"exhaustion",
			{ exhaustion: { level: atlasLevel }, baseVersion: link.lastConditionsVersion },
		);
	}

	/** Записать временные HP в Atlas Combat Companion для токена (его настройки и оверлей). */
	private syncTempHpToCC(view: unknown, tokenId: string, temp: number): "changed" | "same" | "unavailable" {
		const cc = getAtlasCombatCompanion(this.app);
		if (!cc || typeof cc.setTemp !== "function") return "unavailable";
		let current = 0;
		try {
			if (typeof cc.getTemp === "function") current = Number(cc.getTemp(view, tokenId)) || 0;
		} catch {
			current = 0;
		}
		if (current === temp) return "same";
		try {
			cc.setTemp(view, tokenId, temp);
			return "changed";
		} catch (e) {
			console.warn("[LSS-Atlas] CC setTemp error", e);
			return "unavailable";
		}
	}

	// ---- HP Atlas → LSS: подписка, дельты, квитанции ----

	/** Подписаться на изменения открытых Atlas-вью и проверить временные HP CC. */
	private scanAtlasViews() {
		const views = this.atlasViews();
		const live = new Set<AtlasViewStore>();
		for (const { store } of views) {
			live.add(store);
			if (this.viewSubs.has(store)) continue;
			if (typeof store.subscribe !== "function") continue;
			const unsub = store.subscribe((state, prev) => this.onAtlasStoreChange(state, prev));
			if (typeof unsub === "function") this.viewSubs.set(store, unsub);
		}
		for (const [store, unsub] of [...this.viewSubs]) {
			if (live.has(store)) continue;
			try {
				unsub();
			} catch {
				/* ignore */
			}
			this.viewSubs.delete(store);
		}
		this.pollAtlasHp();
	}

	/** Реакция на изменение стора Atlas: ищем HP связанных токенов. */
	private onAtlasStoreChange(state: AtlasViewState, _prev: AtlasViewState) {
		const hpEnabled = this.settings.hpSyncAtlasToLss;
		const condEnabled = this.settings.syncConditions;
		if (!hpEnabled && !condEnabled) return;
		for (const [characterId, link] of Object.entries(this.settings.hpLinks)) {
			if (link.pending) continue;
			const tok = state.objects?.tokens?.[link.tokenId];
			if (!tok) continue;
			let schedule = false;
			if (hpEnabled) {
				const cur = readAtlasTokenHp(tok);
				// Эхо-щит: запись из LSS уже отражена в lastHp* — обратно её не отправляем.
				if (cur && (cur.current !== link.lastHpCurrent || cur.max !== (link.lastHpMax ?? cur.max))) {
					schedule = true;
				}
			}
			if (condEnabled && link.lastConditions) {
				const codes = this.atlasConditionsToLssCodes(tok.conditions);
				if (!this.sameCodeList(codes, link.lastConditions)) schedule = true;
			}
			if (condEnabled && link.lastExhaustion !== undefined) {
				if (this.readAtlasExhaustion(tok) !== link.lastExhaustion) schedule = true;
			}
			if (schedule) this.scheduleAtlasHpCheck(characterId, 500);
		}
	}

	/** Периодическая проверка: изменения temp HP в CC, HP и состояний. */
	private pollAtlasHp() {
		if ((!this.settings.hpSyncAtlasToLss && !this.settings.syncConditions) || !this.connected) return;
		const cc = getAtlasCombatCompanion(this.app);
		for (const [characterId, link] of Object.entries(this.settings.hpLinks)) {
			if (link.pending) continue;
			const ctx = this.findAtlasTokenContext(link.tokenId);
			if (!ctx) continue;
			let schedule = false;
			if (this.settings.hpSyncAtlasToLss) {
				const cur = readAtlasTokenHp(ctx.token);
				if (cur && link.lastHpCurrent !== undefined && cur.current !== link.lastHpCurrent) schedule = true;
				if (cc && link.lastHpTemp !== undefined) {
					const temp = this.readCcTemp(ctx.view, link.tokenId);
					if (temp !== null && temp !== link.lastHpTemp) schedule = true;
				}
			}
			if (this.settings.syncConditions && link.lastConditions) {
				const codes = this.atlasConditionsToLssCodes(ctx.token.conditions);
				if (!this.sameCodeList(codes, link.lastConditions)) schedule = true;
			}
			if (this.settings.syncConditions && link.lastExhaustion !== undefined) {
				if (this.readAtlasExhaustion(ctx.token) !== link.lastExhaustion) schedule = true;
			}
			if (schedule) this.scheduleAtlasHpCheck(characterId, 400);
		}
	}

	private findAtlasTokenContext(tokenId: string): { view: AtlasViewLike; store: AtlasViewStore; token: AtlasToken } | null {
		for (const { view, store } of this.atlasViews()) {
			const tok = store.getState().objects?.tokens?.[tokenId];
			if (tok) return { view, store, token: tok };
		}
		return null;
	}

	private readCcTemp(view: unknown, tokenId: string): number | null {
		const cc = getAtlasCombatCompanion(this.app);
		if (!cc || typeof cc.getTemp !== "function") return null;
		try {
			const n = Number(cc.getTemp(view, tokenId));
			return Number.isFinite(n) ? n : null;
		} catch {
			return null;
		}
	}

	private scheduleAtlasHpCheck(characterId: string, delay = 500) {
		const key = `check:${characterId}`;
		const old = this.hpTimers.get(key);
		if (old !== undefined) window.clearTimeout(old);
		const id = window.setTimeout(() => {
			this.hpTimers.delete(key);
			void this.evaluateAtlasToLss(characterId);
			void this.evaluateConditionsToLss(characterId);
			void this.evaluateExhaustionToLss(characterId);
		}, delay);
		this.hpTimers.set(key, id);
	}

	private hpCommandCreds(): { token: string; roomId: string } | null {
		const token = this.settings.manualToken || this.settings.accessToken;
		const roomId = this.settings.manualRoomId || this.settings.roomId;
		return token && roomId ? { token, roomId } : null;
	}

	/** Сравнить состояние токена с последним известным состоянием LSS и отправить дельту. */
	private async evaluateAtlasToLss(characterId: string) {
		if (!this.settings.hpSyncAtlasToLss) return;
		if (!this.connected) return;
		if (!this.hpCommandCreds()) return;
		const link = this.settings.hpLinks[characterId];
		if (!link || link.pending || link.awaitingDecision) return;
		const ctx = this.findAtlasTokenContext(link.tokenId);
		if (!ctx) return;
		const tokenHp = readAtlasTokenHp(ctx.token);
		if (!tokenHp) return;
		const lssCurrent = link.lastHpCurrent;
		if (typeof lssCurrent !== "number") return;
		const lssTemp = link.lastHpTemp ?? 0;
		const ccTemp = this.readCcTemp(ctx.view, link.tokenId);
		const targetTemp = ccTemp !== null ? ccTemp : lssTemp;
		const targetCurrent = Math.max(0, tokenHp.current);
		if (link.localChange) {
			// Лист был закрыт: обновляем желаемое состояние, но команды не шлём до открытия листа.
			const max = Math.max(0, tokenHp.max);
			const lc = link.localChange;
			if (lc.current !== targetCurrent || lc.max !== max || lc.temp !== targetTemp) {
				link.localChange = { current: targetCurrent, max, temp: targetTemp, at: Date.now() };
				void this.saveSettings();
			}
			return;
		}
		if (targetCurrent === lssCurrent && targetTemp === lssTemp) return;

		let action: Record<string, unknown> | null = null;
		let kind: "hp" | "temp" = "hp";
		let delta: number | undefined;
		let targetHp: number | undefined;
		let targetTempOut: number | undefined;

		if (targetCurrent < lssCurrent) {
			const diff = lssCurrent - targetCurrent;
			if (lssTemp > 0 && targetTemp > 0) {
				// Сначала обнулим temp, чтобы урон в LSS пришёл в текущие HP, а не в temp.
				action = { type: "hp.temp.set", amount: 0 };
				kind = "temp";
				targetTempOut = 0;
			} else {
				// health.damage в LSS сначала снимает temp: учитываем его в сумме,
				// чтобы текущие HP после команды совпали с токеном.
				const amount = diff + (lssTemp > 0 && targetTemp === 0 ? lssTemp : 0);
				action = { type: "health.damage", amount };
				kind = "hp";
				delta = -amount;
				targetHp = targetCurrent;
			}
		} else if (targetCurrent > lssCurrent) {
			const amount = targetCurrent - lssCurrent;
			action = { type: "health.heal", amount };
			kind = "hp";
			delta = amount;
			targetHp = targetCurrent;
		} else if (targetTemp !== lssTemp) {
			action = { type: "hp.temp.set", amount: targetTemp };
			kind = "temp";
			targetTempOut = targetTemp;
		}
		if (!action) return;
		this.sendHpCommand(characterId, link, action, kind, {
			delta,
			targetHp,
			targetTemp: targetTempOut,
			baseVersion: link.lastSnapshotVersion,
		});
	}

	private sendHpCommand(
		characterId: string,
		link: HpLink,
		action: Record<string, unknown>,
		kind: "hp" | "temp" | "condition" | "exhaustion",
		meta: {
			delta?: number;
			targetHp?: number;
			targetTemp?: number;
			condition?: { code: string; active: boolean };
			exhaustion?: { level: number };
			baseVersion?: string;
		},
	) {
		const requestId = `hp-${crypto.randomUUID()}`;
		const listText = (codes: string[] | undefined) =>
			codes && codes.length ? [...codes].sort().join(", ") : "—";
		const hpText = `${link.lastHpCurrent ?? "?"}/${link.lastHpMax ?? "?"}`;
		const tempText = `temp ${link.lastHpTemp ?? 0}`;
		let before = "—";
		let after = "—";
		if (action.type === "hp.temp.set") {
			before = tempText;
			after = `temp ${typeof meta.targetTemp === "number" ? meta.targetTemp : Number(action.amount)}`;
		} else if (action.type === "health.damage" || action.type === "health.heal") {
			before = `${hpText} · ${tempText}`;
			const max = link.lastHpMax ?? "?";
			after =
				typeof meta.targetHp === "number"
					? `${meta.targetHp}/${max} · ${tempText}`
					: `${hpText} · ${tempText}`;
		} else if (action.type === "condition.add" || action.type === "condition.remove") {
			const codes = [...(link.lastConditions ?? [])];
			const code = typeof action.condition === "string" ? action.condition : "";
			before = listText(codes);
			if (action.type === "condition.add") {
				if (code && !codes.includes(code)) codes.push(code);
			} else {
				const idx = codes.indexOf(code);
				if (idx >= 0) codes.splice(idx, 1);
			}
			after = listText(codes);
		} else if (action.type === "exhaustion.set") {
			before = `уровень ${link.lastExhaustion ?? 0}`;
			after = `уровень ${Number(action.value ?? 0)}`;
		}
		link.pending = { requestId, kind, action, ...meta, before, after, sentAt: Date.now() };
		void this.saveSettings();
		const desc =
			action.type === "health.damage"
				? `health.damage ${String(action.amount)}`
				: action.type === "health.heal"
					? `health.heal ${String(action.amount)}`
					: action.type === "hp.temp.set"
						? `hp.temp.set ${String(action.amount)}`
						: action.type === "exhaustion.set"
							? `exhaustion.set ${String(action.value)}`
							: action.type === "condition.add"
								? `condition.add ${String(action.condition)}`
								: `condition.remove ${String(action.condition)}`;
		this.log(
			`команда · ${kind} · ${this.getCharacterName(characterId)} [${characterId}]: ${desc} · ` +
				`requestId: ${requestId}`,
		);
		void this.postPendingHpCommand(characterId);
	}

	private async postPendingHpCommand(characterId: string) {
		const link = this.settings.hpLinks[characterId];
		const pending = link?.pending;
		if (!link || !pending) return;
		const creds = this.hpCommandCreds();
		if (!creds) {
			this.log("hp ← Atlas: нет токена или roomId — команда не отправлена");
			link.pending = undefined;
			void this.saveSettings();
			return;
		}
		try {
			const res = await requestUrl({
				url: `${API_BASE}/character-api/v1/rooms/${creds.roomId}/characters/${characterId}/commands`,
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${creds.token}`,
				},
				body: JSON.stringify({ requestId: pending.requestId, action: pending.action }),
			});
			if (res.status === 429) {
				const retryAfter = Number(res.headers?.["retry-after"] ?? res.headers?.["Retry-After"]) || 3;
				this.log(`hp ← Atlas: лимит 429 — повтор через ${retryAfter} с`);
				this.schedulePendingRetry(characterId, retryAfter * 1000);
				return;
			}
			if (res.status >= 300) {
				let code = "";
				try {
					const err = JSON.parse(res.text) as { code?: string };
					code = err.code ?? "";
				} catch {
					/* ignore */
				}
				link.pending = undefined;
				void this.saveSettings();
				const streak = (this.rejectedStreak.get(characterId) ?? 0) + 1;
				this.rejectedStreak.set(characterId, streak);
				this.log(
					`hp ← Atlas: команда не принята (HTTP ${res.status}${code ? `, ${code}` : ""}), подряд ${streak}`,
				);
				if (code === "revision_conflict") this.scheduleConflictRetry(characterId);
				if (streak >= 3) {
					this.rejectedStreak.delete(characterId);
					this.disableAtlasHpSync(
						`3 отказа подряд у «${this.getCharacterName(characterId)}» (${code || `HTTP ${res.status}`})`,
					);
				}
				return;
			}
			let receipt: CommandReceiptLike | null = null;
			try {
				receipt = JSON.parse(res.text) as CommandReceiptLike;
			} catch {
				receipt = null;
			}
			if (receipt) this.handleCommandReceipt(characterId, receipt);
		} catch (e) {
			pending.retries = (pending.retries ?? 0) + 1;
			this.log(`hp ← Atlas: ошибка сети — ${String(e)} (попытка ${pending.retries})`);
			if (pending.retries > 3) {
				link.pending = undefined;
				void this.saveSettings();
				return;
			}
			void this.saveSettings();
			this.schedulePendingRetry(characterId, 2000);
		}
	}

	private schedulePendingRetry(characterId: string, delay: number) {
		const key = `retry:${characterId}`;
		const old = this.hpTimers.get(key);
		if (old !== undefined) window.clearTimeout(old);
		const id = window.setTimeout(() => {
			this.hpTimers.delete(key);
			const link = this.settings.hpLinks[characterId];
			if (link?.pending) void this.postPendingHpCommand(characterId);
		}, delay);
		this.hpTimers.set(key, id);
	}

	private schedulePendingReceiptCheck(characterId: string, delay: number) {
		const key = `receipt:${characterId}`;
		const old = this.hpTimers.get(key);
		if (old !== undefined) window.clearTimeout(old);
		const id = window.setTimeout(() => {
			this.hpTimers.delete(key);
			void this.checkPendingReceipt(characterId);
		}, delay);
		this.hpTimers.set(key, id);
	}

	/** Событие SSE command: квитанция по нашей pending-команде. */
	private onCommandEvent(data: string) {
		try {
			const receipt = JSON.parse(data) as CommandReceiptLike;
			if (!receipt.requestId) return;
			for (const [characterId, link] of Object.entries(this.settings.hpLinks)) {
				if (link.pending?.requestId !== receipt.requestId) continue;
				if (receipt.characterId && receipt.characterId !== characterId) continue;
				this.handleCommandReceipt(characterId, receipt);
				return;
			}
		} catch (e) {
			console.warn("[LSS-Atlas] command event parse error", e);
		}
	}

	/** Запомнить желаемое состояние HP токена, когда лист LSS недоступен. */
	private captureLocalChange(link: HpLink) {
		const ctx = this.findAtlasTokenContext(link.tokenId);
		const hp = ctx ? readAtlasTokenHp(ctx.token) : null;
		if (!hp) return;
		const ccTemp = ctx ? this.readCcTemp(ctx.view, link.tokenId) : null;
		link.localChange = {
			current: Math.max(0, hp.current),
			max: Math.max(0, hp.max),
			temp: ccTemp !== null ? ccTemp : (link.lastHpTemp ?? 0),
			at: Date.now(),
		};
		void this.saveSettings();
	}

	private handleCommandReceipt(characterId: string, receipt: CommandReceiptLike) {
		const link = this.settings.hpLinks[characterId];
		const pending = link?.pending;
		if (!link || !pending) return;
		if (receipt.requestId && receipt.requestId !== pending.requestId) return;
		const phase = receipt.phase ?? "";
		if (phase === "queued" || phase === "claimed") return;
		if (phase === "saved" || phase === "unchanged") {
			const res = receipt.result;
			if (res) {
				if (typeof res.current === "number") link.lastHpCurrent = res.current;
				if (typeof res.max === "number") link.lastHpMax = res.max;
				if (typeof res.temp === "number") link.lastHpTemp = res.temp;
			}
			if (pending.kind === "condition") {
				const condCode = typeof res?.condition === "string" ? res.condition : pending.condition?.code;
				const condActive = typeof res?.active === "boolean" ? res.active : pending.condition?.active;
				if (condCode && typeof condActive === "boolean") {
					this.applyConditionResult(link, condCode, condActive);
					// LSS мог не снять заблокированное состояние — приводим токен к состоянию LSS.
					this.applyConditionsToToken(link, link.lastConditions ?? []);
				}
				link.localConditions = undefined;
			}
			if (pending.kind === "exhaustion") {
				const level = typeof res?.level === "number" ? res.level : pending.exhaustion?.level;
				if (typeof level === "number") {
					link.lastExhaustion = this.clampExhaustion(level);
					const ctx = this.findAtlasTokenContext(link.tokenId);
					const codes =
						link.lastConditions ??
						(ctx ? this.atlasConditionsToLssCodes(ctx.token.conditions) : []);
					this.applyConditionsToToken(link, codes, link.lastExhaustion);
				}
				link.localExhaustion = undefined;
			}
			if (receipt.serverVersion) link.minSnapshotVersion = receipt.serverVersion;
			link.pending = undefined;
			link.localChange = undefined;
			this.rejectedStreak.delete(characterId);
			this.conflictRetries.delete(characterId);
			void this.saveSettings();
			const what =
				pending.kind === "temp"
					? "temp HP"
					: pending.kind === "condition"
						? "состояние"
						: pending.kind === "exhaustion"
							? "истощение"
							: "HP";
			const resultText =
				pending.kind === "condition"
					? res && typeof res.condition === "string"
						? ` → ${res.condition}: ${res.active ? "активно" : "снято"}`
						: ""
					: pending.kind === "exhaustion"
						? res && typeof res.level === "number"
							? ` → уровень ${res.level}`
							: ""
						: res
							? ` → ${res.current ?? "?"}/${res.max ?? "?"}` +
								(typeof res.temp === "number" ? ` · temp ${res.temp}` : "")
							: "";
			const field =
				pending.kind === "condition"
					? "состояния"
					: pending.kind === "exhaustion"
						? "истощение"
						: pending.kind === "temp"
							? "temp HP"
							: "HP";
			let before = pending.before ?? "—";
			let after = pending.after ?? "—";
			if (pending.kind === "hp") {
				before = pending.before ?? "—";
				after =
					`${link.lastHpCurrent ?? "?"}/${link.lastHpMax ?? "?"}` +
					` · temp ${link.lastHpTemp ?? 0}`;
			} else if (pending.kind === "temp") {
				before = pending.before ?? "—";
				after = `temp ${link.lastHpTemp ?? 0}`;
			} else if (pending.kind === "condition") {
				before = pending.before ?? "—";
				const codes = link.lastConditions ?? [];
				after = codes.length ? [...codes].sort().join(", ") : "—";
			} else if (pending.kind === "exhaustion") {
				before = pending.before ?? "—";
				after = `уровень ${link.lastExhaustion ?? 0}`;
			}
			this.logApply({
				characterId,
				tokenId: link.tokenId,
				field,
				before,
				after,
				source: "Atlas → LSS",
				requestId: pending.requestId,
			});
			this.log(
				`hp ← Atlas: ${this.getCharacterName(characterId)} — ${what} ${phase}${resultText}`,
			);
			if (phase === "saved") this.scheduleAtlasHpCheck(characterId, 250);
			return;
		}
		if (phase === "unknown") {
			this.log(`hp ← Atlas: ${this.getCharacterName(characterId)} — итог не подтверждён, проверяю квитанцию`);
			this.schedulePendingReceiptCheck(characterId, 1000);
			return;
		}
		if (phase === "rejected") {
			const code = receipt.code ?? "unknown";
			link.pending = undefined;
			void this.saveSettings();
			if (code === "unavailable") {
				// Лист закрыт: не повторяем в цикле и не считаем это сбоем.
				// Запоминаем желаемое состояние — сверимся, когда лист откроется.
				if (pending.kind === "condition") {
					const ctx = this.findAtlasTokenContext(link.tokenId);
					link.localConditions = ctx
						? this.atlasConditionsToLssCodes(ctx.token.conditions)
						: (link.localConditions ?? link.lastConditions ?? []);
					void this.saveSettings();
				} else if (pending.kind === "exhaustion") {
					const ctx = this.findAtlasTokenContext(link.tokenId);
					link.localExhaustion = ctx ? this.readAtlasExhaustion(ctx.token) : (link.localExhaustion ?? link.lastExhaustion ?? 0);
					void this.saveSettings();
				} else {
					this.captureLocalChange(link);
				}
				this.log(
					`hp ← Atlas: ${this.getCharacterName(characterId)} — лист закрыт или недоступен, ` +
						`изменение запомнено и будет сверено при открытии`,
				);
				return;
			}
			const streak = (this.rejectedStreak.get(characterId) ?? 0) + 1;
			this.rejectedStreak.set(characterId, streak);
			this.log(`hp ← Atlas: ${this.getCharacterName(characterId)} — отклонено (${code}), подряд ${streak}`);
			if (code === "revision_conflict") this.scheduleConflictRetry(characterId);
			if (streak >= 3) {
				this.rejectedStreak.delete(characterId);
				this.disableAtlasHpSync(`3 отказа подряд у «${this.getCharacterName(characterId)}» (${code})`);
			}
		}
	}

	private async checkPendingReceipt(characterId: string) {
		const link = this.settings.hpLinks[characterId];
		const pending = link?.pending;
		if (!link || !pending) return;
		const creds = this.hpCommandCreds();
		if (!creds) return;
		try {
			const res = await requestUrl({
				url: `${API_BASE}/character-api/v1/rooms/${creds.roomId}/characters/${characterId}/commands/${encodeURIComponent(pending.requestId)}`,
				method: "GET",
				headers: { Authorization: `Bearer ${creds.token}` },
			});
			if (res.status === 200) {
				try {
					const receipt = JSON.parse(res.text) as CommandReceiptLike;
					this.handleCommandReceipt(characterId, receipt);
				} catch {
					/* ignore */
				}
				if (this.settings.hpLinks[characterId]?.pending) {
					this.schedulePendingReceiptCheck(characterId, 2000);
				}
				return;
			}
			if (res.status === 404) {
				pending.retries = (pending.retries ?? 0) + 1;
				if (pending.retries <= 2) {
					void this.saveSettings();
					this.log(`hp ← Atlas: квитанция не найдена — повтор с тем же requestId (${pending.retries})`);
					void this.postPendingHpCommand(characterId);
				} else {
					link.pending = undefined;
					void this.saveSettings();
					this.log("hp ← Atlas: квитанция недоступна, повтор остановлен");
				}
				return;
			}
			if (res.status === 429) {
				const retryAfter = Number(res.headers?.["retry-after"] ?? res.headers?.["Retry-After"]) || 3;
				this.schedulePendingReceiptCheck(characterId, retryAfter * 1000);
				return;
			}
			this.schedulePendingReceiptCheck(characterId, 2000);
		} catch {
			this.schedulePendingReceiptCheck(characterId, 2000);
		}
	}

	// ---- Фаза 4: сверка после переподключения, конфликты, порог отказов ----

	/** Публичный запуск сверки (кнопка в настройках). */
	reconcileHpWithLss() {
		void this.runReconcileHp(true);
	}

	/** Применить к токенам уже прочитанные из LSS значения HP (например, после включения тумблера). */
	applyLastLssHpToAtlas(characterId: string) {
		const link = this.settings.hpLinks[characterId];
		if (!link || typeof link.lastHpCurrent !== "number" || typeof link.lastHpMax !== "number") return;
		this.syncHpFromLss(
			characterId,
			{ snapshotVersion: link.lastSnapshotVersion, freshness: "current" },
			{
				current: link.lastHpCurrent,
				max: link.lastHpMax,
				temp: link.lastHpTemp ?? 0,
			},
			true,
		);
	}

	getCachedCharacterState(characterId: string): CharacterStateResponse | undefined {
		return this.charStates.get(characterId);
	}

	/** Обновить снимок персонажа для панели бросков и кэша. */
	async refreshCharacterState(characterId: string): Promise<CharacterStateResponse | null> {
		const st = await this.fetchCharacterState(characterId);
		if (st?.characterId) {
			const snap = st.snapshot;
			this.charInfo.set(st.characterId, {
				name: snap?.name ?? this.roster.get(st.characterId) ?? "",
				race: snap?.race,
				class: snap?.class,
			});
		}
		return st;
	}

	async exportLogToFile(): Promise<string | null> {
		if (this.logLines.length === 0) {
			new Notice("Журнал пуст.");
			return null;
		}
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		const path = `lss-atlas-bridge-log-${stamp}.txt`;
		const content = this.logLines
			.map((l) => `[${new Date(l.ts).toISOString()}] ${l.text}`)
			.join("\n");
		try {
			await this.app.vault.create(path, content);
			new Notice(`Журнал сохранён: ${path}`);
			this.log(`экспорт журнала: ${path}`);
			return path;
		} catch (e) {
			new Notice(`Не удалось сохранить журнал: ${String(e)}`);
			return null;
		}
	}

	async checkSynchronizationNow(): Promise<void> {
		const lines: string[] = [];
		lines.push(`Проверка синхронизации LSS → Atlas: ${new Date().toLocaleString()}`);
		lines.push(`Соединение: ${this.connected ? "подключено" : "отключено"}${this.executorReady ? " · исполнитель готов" : ""}`);
		const ids = Object.keys(this.settings.hpLinks);
		if (ids.length === 0) lines.push("Связанных персонажей нет.");
		const fetched: Array<{ id: string; st: CharacterStateResponse | null }> = [];
		for (const id of ids) {
			let st: CharacterStateResponse | null = null;
			try {
				st = await this.refreshCharacterState(id);
			} catch {
				st = null;
			}
			if (st?.snapshot) this.onCharacter(JSON.stringify(st));
			fetched.push({ id, st });
		}
		if (fetched.length > 0) await new Promise((r) => window.setTimeout(r, 800));
		for (const { id, st } of fetched) {
			const name = this.getCharacterName(id);
			const link = this.settings.hpLinks[id];
			if (!link) continue;
			lines.push("");
			lines.push(`${name} [${id}]`);
			const tok = this.getAtlasTokens().get(link.tokenId);
			lines.push(
				`  токен: ${tok ? `${tok.name ?? "?"} [${link.tokenId}]` : `не найден [${link.tokenId}]`}` +
					`${tok?.statblockPath ? ` · ${tok.statblockPath}` : ""}`,
			);
			if (!st) {
				lines.push("  снимок: не получен (нет токена/roomId или ошибка сети)");
				continue;
			}
			const snap = st.snapshot;
			lines.push(`  снимок: ${st.freshness ?? "?"}${st.snapshotVersion ? ` · v ${st.snapshotVersion}` : ""}`);
			if (snap) {
				const res = Array.isArray(snap.resources) ? snap.resources : [];
				const resText = res
					.filter((r) => r?.name)
					.slice(0, 4)
					.map((r) => `${r.name}: ${r.current ?? "?"}/${r.max ?? "∞"}`)
					.join("; ");
				lines.push(`  HP: ${snap.hp?.current ?? "—"}/${snap.hp?.max ?? "—"}${snap.hp?.temp ? ` · temp ${snap.hp.temp}` : ""}`);
				lines.push(`  ресурсы: ${res.length}${resText ? ` (${resText})` : ""}`);
				lines.push(`  монеты: ${this.formatLssCoins(snap.coins) ?? "нет данных"}`);
			}
			lines.push(
				`  синхронизация: ресурсы=${this.getLinkSync(id, "resources") ? "вкл" : "выкл"}, ` +
					`монеты=${this.getLinkSync(id, "coins") ? "вкл" : "выкл"}, ` +
					`карточка=${this.getLinkSync(id, "sheet") ? "вкл" : "выкл"}, ` +
					`портрет=${this.getLinkSync(id, "portrait") ? "вкл" : "выкл"}`,
			);
			const path = link.statblockPath ?? tok?.statblockPath;
			const file = path ? this.app.vault.getAbstractFileByPath(path) : null;
			if (!(file instanceof TFile)) {
				lines.push(`  статблок: не найден${path ? ` (${path})` : ""}`);
				continue;
			}
			const fm = (this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}) as Record<string, unknown>;
			const expected = ["ac", "cast_level", "lss_resources", "lss_coins"];
			const missing = expected.filter((k) => fm[k] === undefined);
			const present = expected
				.filter((k) => fm[k] !== undefined)
				.map((k) =>
					k === "lss_resources"
						? `lss_resources:${Array.isArray(fm[k]) ? (fm[k] as unknown[]).length : 0}`
						: k === "lss_coins"
							? `lss_coins:${String(fm[k])}`
							: k,
				);
			lines.push(`  поля статблока: ${present.join("; ") || "—"}`);
			if (missing.length > 0) lines.push(`  отсутствуют или не заполнены: ${missing.join(", ")}`);
			else lines.push("  все ожидаемые поля на месте");
			if (st.freshness && st.freshness !== "current") lines.push("  внимание: снимок не current — изменения пропущены");
		}
		const report = lines.join("\n");
		this.log("проверка синхронизации завершена");
		new SyncReportModal(this.app, report).open();
	}

	openLssRollPanel(characterId?: string) {
		new LssRollModal(this.app, this, characterId).open();
	}

	openLssRollPanelForSelected() {
		const selected = this.getSelectedAtlasTokens();
		let characterId: string | undefined;
		if (selected.length === 1) {
			const hit = Object.entries(this.settings.hpLinks).find(([, link]) => link.tokenId === selected[0].id);
			characterId = hit?.[0];
		}
		this.openLssRollPanel(characterId);
	}

	/** Отправить команду броска в лист LSS (weapon/ability/skill/initiative/dice). */
	async sendLssCommand(
		characterId: string,
		action: Record<string, unknown>,
		label: string,
	): Promise<boolean> {
		const creds = this.hpCommandCreds();
		if (!creds) {
			new Notice("LSS: нет токена или roomId для отправки команды.");
			return false;
		}
		const type = String(action.type ?? "");
		const cached = this.charStates.get(characterId);
		if (Array.isArray(cached?.actions) && !cached.actions.includes(type)) {
			const msg =
				`бросок LSS: действие «${type}» недоступно для ${this.getCharacterName(characterId)} ` +
				"(лист только для чтения или действие не поддерживается)";
			this.log(msg);
			new Notice(msg);
			return false;
		}
		const requestId = `roll-${crypto.randomUUID()}`;
		try {
			const res = await requestUrl({
				url: `${API_BASE}/character-api/v1/rooms/${creds.roomId}/characters/${characterId}/commands`,
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${creds.token}`,
				},
				body: JSON.stringify({ requestId, action }),
			});
			let receipt: LssRollReceipt | null = null;
			try {
				receipt = JSON.parse(res.text) as LssRollReceipt;
			} catch {
				receipt = null;
			}
			if (res.status >= 300) {
				const msg = `бросок LSS: ${label} — HTTP ${res.status}${receipt?.code ? ` (${receipt.code})` : ""}`;
				this.log(msg);
				new Notice(msg);
				return false;
			}
			const phase = receipt?.phase ?? "?";
			if (phase === "rejected") {
				const code = receipt?.code ?? receipt?.reason ?? "rejected";
				const msg = `бросок LSS: ${label} — отклонено (${code})`;
				this.log(`${msg} · requestId: ${requestId}`);
				new Notice(msg);
				return false;
			}
			const rec = receipt?.roll?.record;
			const detail =
				rec && typeof rec.total === "number"
					? `: ${rec.formula ?? rec.notation ?? ""} = ${rec.total}`
					: "";
			this.log(
				`бросок LSS: ${this.getCharacterName(characterId)} [${characterId}] — ${label} — ` +
					`${phase}${detail} · requestId: ${requestId}`,
			);
			return true;
		} catch (e) {
			const msg = `бросок LSS: ${label} — ошибка сети: ${String(e)}`;
			this.log(msg);
			new Notice(msg);
			return false;
		}
	}

	private async fetchCharacterState(characterId: string): Promise<CharacterStateResponse | null> {
		const creds = this.hpCommandCreds();
		if (!creds) return null;
		try {
			const res = await requestUrl({
				url: `${API_BASE}/character-api/v1/rooms/${creds.roomId}/characters/${characterId}`,
				method: "GET",
				headers: { Authorization: `Bearer ${creds.token}` },
			});
			if (res.status >= 300) return null;
			const st = JSON.parse(res.text) as CharacterStateResponse;
			if (st.characterId) this.charStates.set(st.characterId, st);
			return st;
		} catch {
			return null;
		}
	}

	/** Сверка HP связанных персонажей с LSS после переподключения. */
	private async runReconcileHp(manual = false) {
		if (this.reconcileInFlight) return;
		if (!manual && !this.settings.hpSyncAtlasToLss) return;
		if (!this.connected) return;
		if (!this.hpCommandCreds()) return;
		this.reconcileInFlight = true;
		try {
			this.scanAtlasViews();
			for (const [characterId, link] of Object.entries(this.settings.hpLinks)) {
				if (!this.connected) break;
				if (!link || link.pending) continue;
				if (this.mismatchPending.has(characterId)) continue;
				const st = await this.fetchCharacterState(characterId);
				const h = st?.snapshot?.hp;
				if (!st || st.freshness !== "current" || !h || typeof h.current !== "number" || typeof h.max !== "number") continue;
				const freshLink = this.settings.hpLinks[characterId];
				if (!freshLink || freshLink.pending) continue;
				const ctx = this.findAtlasTokenContext(freshLink.tokenId);
				if (!ctx) continue;
				const tokHp = readAtlasTokenHp(ctx.token);
				if (!tokHp) continue;
				const ccTemp = this.readCcTemp(ctx.view, freshLink.tokenId);
				const lssTemp = typeof h.temp === "number" ? h.temp : 0;
				const atlasTemp = ccTemp !== null ? ccTemp : lssTemp;
				const differs = tokHp.current !== h.current || tokHp.max !== h.max || atlasTemp !== lssTemp;
				if (!differs) {
					freshLink.lastHpCurrent = h.current;
					freshLink.lastHpMax = h.max;
					freshLink.lastHpTemp = lssTemp;
					if (st.snapshotVersion) freshLink.lastSnapshotVersion = st.snapshotVersion;
					freshLink.minSnapshotVersion = undefined;
					if (freshLink.awaitingDecision) {
						freshLink.awaitingDecision = false;
						this.mismatchCounts.delete(characterId);
					}
					void this.saveSettings();
					continue;
				}
				this.queueHpMismatch({
					characterId,
					name: this.getCharacterName(characterId),
					tokenId: freshLink.tokenId,
					lss: { current: h.current, max: h.max, temp: lssTemp },
					atlas: { current: tokHp.current, max: tokHp.max, temp: atlasTemp },
					snapshotVersion: st.snapshotVersion ?? undefined,
					freshness: st.freshness,
				});
			}
		} finally {
			this.reconcileInFlight = false;
			this.showNextMismatch();
		}
	}

	private queueHpMismatch(item: HpMismatchItem) {
		const link = this.settings.hpLinks[item.characterId];
		if (!link) return;
		if (this.mismatchPending.has(item.characterId)) return;
		const count = (this.mismatchCounts.get(item.characterId) ?? 0) + 1;
		this.mismatchCounts.set(item.characterId, count);
		if (count >= 2) {
			this.disableAtlasHpSync(
				`повторное расхождение HP у «${item.name}» (LSS ${item.lss.current}/${item.lss.max}` +
					`${item.lss.temp > 0 ? ` · temp ${item.lss.temp}` : ""}, Atlas ${item.atlas.current}/${item.atlas.max}` +
					`${item.atlas.temp > 0 ? ` · temp ${item.atlas.temp}` : ""})`,
			);
			return;
		}
		link.awaitingDecision = true;
		void this.saveSettings();
		this.mismatchPending.add(item.characterId);
		this.mismatchQueue.push(item);
		this.log(
			`hp: расхождение после переподключения — ${item.name}: ` +
				`LSS ${item.lss.current}/${item.lss.max}${item.lss.temp > 0 ? ` · temp ${item.lss.temp}` : ""} · ` +
				`Atlas ${item.atlas.current}/${item.atlas.max}${item.atlas.temp > 0 ? ` · temp ${item.atlas.temp}` : ""}`,
		);
		this.showNextMismatch();
	}

	private showNextMismatch() {
		if (this.mismatchModalOpen) return;
		const item = this.mismatchQueue.shift();
		if (!item) return;
		this.mismatchModalOpen = true;
		new HpMismatchModal(this.app, item, (choice) => {
			this.mismatchModalOpen = false;
			this.resolveHpMismatch(item, choice);
			this.showNextMismatch();
		}).open();
	}

	private resolveHpMismatch(item: HpMismatchItem, choice: "lss" | "atlas" | "later") {
		const link = this.settings.hpLinks[item.characterId];
		if (!link) return;
		this.mismatchPending.delete(item.characterId);
		if (choice === "later") {
			link.awaitingDecision = true;
			void this.saveSettings();
			this.log(`hp: ${item.name} — решение отложено, синхронизация Atlas → LSS по персонажу приостановлена`);
			return;
		}
		link.awaitingDecision = false;
		link.localChange = undefined;
		this.mismatchCounts.delete(item.characterId);
		if (choice === "lss") {
			this.syncHpFromLss(
				item.characterId,
				{ snapshotVersion: item.snapshotVersion, freshness: item.freshness },
				item.lss,
				true,
			);
			this.log(`hp: ${item.name} — мастер принял значение LSS`);
			return;
		}
		// Принять Atlas: база — текущее состояние LSS; максимум остаётся из LSS.
		link.lastHpCurrent = item.lss.current;
		link.lastHpMax = item.lss.max;
		link.lastHpTemp = item.lss.temp;
		if (item.snapshotVersion) link.lastSnapshotVersion = item.snapshotVersion;
		link.minSnapshotVersion = undefined;
		const ctx = this.findAtlasTokenContext(link.tokenId);
		if (ctx && ctx.store.getState().updateToken) {
			const tokHp = readAtlasTokenHp(ctx.token);
			if (tokHp && tokHp.max !== item.lss.max) {
				const patch = buildAtlasHpPatch(ctx.token, { current: tokHp.current, max: item.lss.max }, true);
				ctx.store.getState().updateToken?.(link.tokenId, patch as unknown as Record<string, unknown>);
			}
		}
		void this.saveSettings();
		this.log(`hp: ${item.name} — мастер принял значение Atlas, отправляю дельту в LSS`);
		this.scheduleAtlasHpCheck(item.characterId, 100);
	}

	private disableAtlasHpSync(reason: string) {
		const was = this.settings.hpSyncAtlasToLss;
		if (was) {
			this.settings.hpSyncAtlasToLss = false;
			void this.saveSettings();
		}
		this.log(`hp ← Atlas: синхронизация отключена — ${reason}`);
		new Notice(
			`Синхронизация HP из Atlas в LSS отключена: ${reason}. Включите её снова в настройках после проверки.`,
		);
	}

	private scheduleConflictRetry(characterId: string) {
		const n = this.conflictRetries.get(characterId) ?? 0;
		if (n >= 1) {
			this.conflictRetries.delete(characterId);
			this.log(`hp ← Atlas: ${this.getCharacterName(characterId)} — повторный revision_conflict, авто-повтор остановлен`);
			return;
		}
		this.conflictRetries.set(characterId, n + 1);
		const key = `conflict:${characterId}`;
		const old = this.hpTimers.get(key);
		if (old !== undefined) window.clearTimeout(old);
		const id = window.setTimeout(() => {
			this.hpTimers.delete(key);
			void this.retryAfterConflict(characterId);
		}, 300);
		this.hpTimers.set(key, id);
	}

	private async retryAfterConflict(characterId: string) {
		const link = this.settings.hpLinks[characterId];
		if (!link || link.pending) return;
		const st = await this.fetchCharacterState(characterId);
		const h = st?.snapshot?.hp;
		if (!st || st.freshness !== "current" || !h || typeof h.current !== "number" || typeof h.max !== "number") {
			this.log(`hp ← Atlas: ${this.getCharacterName(characterId)} — не удалось перечитать снимок после конфликта`);
			return;
		}
		link.lastHpCurrent = h.current;
		link.lastHpMax = h.max;
		if (typeof h.temp === "number") link.lastHpTemp = h.temp;
		if (st.snapshotVersion) link.lastSnapshotVersion = st.snapshotVersion;
		link.minSnapshotVersion = undefined;
		void this.saveSettings();
		this.log(`hp ← Atlas: ${this.getCharacterName(characterId)} — снимок перечитан, пересчитываю дельту`);
		this.scheduleAtlasHpCheck(characterId, 100);
	}

	private disposeHpSync() {
		for (const cleanup of [...this.slotNameGuards]) cleanup();
		this.slotNameGuards.clear();
		for (const unsub of this.viewSubs.values()) {
			try {
				unsub();
			} catch {
				/* ignore */
			}
		}
		this.viewSubs.clear();
		for (const id of this.hpTimers.values()) window.clearTimeout(id);
		this.hpTimers.clear();
	}

	/** Ручная привязка персонажа к выбранному токену Atlas. */
	linkCharacterToToken(characterId: string, token: AtlasToken): boolean {
		if (!token.id) return false;
		const busy = Object.entries(this.settings.hpLinks).find(([cid, l]) => l.tokenId === token.id && cid !== characterId);
		if (busy) {
			new Notice(`Токен уже связан с персонажем «${this.getCharacterName(busy[0])}». Сначала отвяжите его.`);
			return false;
		}
		this.settings.hpLinks[characterId] = {
			tokenId: token.id,
			statblockPath: token.statblockPath,
		};
		void this.saveSettings();
		this.hpWarned.clear();
		this.log(
			`hp-связь: ${this.getCharacterName(characterId)} → токен ${token.name ?? token.id} [${token.id}] — вручную`,
		);
		return true;
	}

	/** Развязать персонажа и токен. */
	unlinkCharacter(characterId: string): void {
		const link = this.settings.hpLinks[characterId];
		if (!link) return;
		delete this.settings.hpLinks[characterId];
		void this.saveSettings();
		this.hpWarned.clear();
		this.log(`hp-связь: ${this.getCharacterName(characterId)} отвязан от токена ${link.tokenId}`);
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
			this.autoLinkAll();
			this.checkHpLinkOrphans();
			// Подключение активно — зелёная индикация + короткое уведомление (после подгрузки снимков)
			const wasConnected = this.connected;
			this.connected = true;
			this.reconnectDelay = 3000;
			if (!wasConnected) void this.runReconcileHp();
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

	/** Обработка события character — полный снимок персонажа (раса/класс, карточка, портрет). */
	private onCharacter(data: string) {
		try {
			const st = JSON.parse(data) as CharacterStateResponse;
			const id = st.characterId;
			const snap = st.snapshot;
			if (!id) return;
			this.charStates.set(id, st);
			this.charInfo.set(id, {
				name: snap?.name ?? this.roster.get(id) ?? "",
				race: snap?.race,
				class: snap?.class,
			});
			this.log(`снимок: ${snap?.name ?? id} (${snap?.race ?? "?"} — ${snap?.class ?? "?"})`);
			this.autoLinkCharacter(id, snap?.name ?? this.roster.get(id));
			this.syncHpFromLss(
				id,
				{ snapshotVersion: st.snapshotVersion, freshness: st.freshness },
				snap?.hp,
			);
			this.syncConditionsFromLss(
				id,
				{ snapshotVersion: st.snapshotVersion, freshness: st.freshness },
				snap?.statuses,
				snap?.exhaustion,
			);
			this.syncSpellSlotsFromLss(
				id,
				{ snapshotVersion: st.snapshotVersion, freshness: st.freshness },
				snap?.spellSlots,
				snap?.spellPactSlots,
			);
			this.syncSheetDataFromLss(
				id,
				{ snapshotVersion: st.snapshotVersion, freshness: st.freshness },
				snap,
			);
			void this.syncPortraitFromLss(
				id,
				{ snapshotVersion: st.snapshotVersion, freshness: st.freshness },
				snap,
			);
			this.syncResourcesFromLss(
				id,
				{ snapshotVersion: st.snapshotVersion, freshness: st.freshness },
				snap,
			);
			this.checkHpLinkOrphans();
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
			// Если LSS не знает про порог класса, используем ручной порог персонажа (по умолчанию 20).
			const isAttack = /d20/i.test(notation) && !/проверк|спасброс|сброс|сложность/i.test(title + " " + kind);
			const attackD20s = d20sFromParts(rec?.parts);
			const nat = lssNat(attackD20s, notation, total);
			const critThreshold = this.getCritThreshold(evt.characterId);
			const isCrit =
				evt.roll?.display?.isCritHit === true ||
				(isAttack && nat !== null && nat >= critThreshold && attackD20s.length > 0);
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
			const expiresMs = Date.parse(req.expiresAt);
			if (Number.isFinite(expiresMs) && Date.now() > expiresMs) {
				this.log(`Внешний бросок: запрос ${req.requestId} истёк (${req.expiresAt}), пропуск`);
				return;
			}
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
			const intent =
				req.intent === "advantage" || req.intent === "disadvantage" ? req.intent : undefined;
			const formulaHasAdv = /(?:^|[^a-z])(?:kh|kl)\d+/i.test(req.formula);
			const diceExtra = intent && !formulaHasAdv ? { advantage: intent } : undefined;
			try {
				const r = dice.rollDice(
					req.formula,
					{
						type: "statblock",
						acc: true,
						tokenName: char,
						abilityName: label,
					},
					undefined,
					diceExtra,
				);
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
			const card = evt.spell.card;
			const hasHealingEffect = !!card?.effects?.some((e) => e?.kind === "healing");
			const isHealSpell = hasHealingEffect || /лечени|исцел|heal|healing|восстанов/i.test(name);
			// Массовое лечение: до скольких существ оно распространяется (кликов цели).
			const healTargets = /множественное\s*лечащее|mass\s*healing\s*word|mass\s*heal|молебен\s*лечения|prayer\s*of\s*healing|prayer\s*healing/i.test(name)
				? 6
				: 1;
			let healTotal = 0;
			let healFormula = "";
			const rolls = evt.rolls ?? [];
			const targetCount = targetCountFromCard(card);
			const payment = typeof evt.spell.payment === "string" ? evt.spell.payment : "";
			if (payment) this.log(`заклинание: ${name} — оплата: ${payment}`);
			if (
				(payment === "spells" || payment === "spellsPact") &&
				typeof evt.spell.castLevel === "number"
			) {
				void this.applyCastPaymentToAtlas(
					evt.characterId,
					evt.spell.castLevel,
					payment === "spellsPact",
				);
			} else if (payment === "charge") {
				this.log(`заклинание: ${name} — оплата зарядами, обновляю снимок ресурсов`);
				window.setTimeout(() => {
					void this.refreshCharacterState(evt.characterId).then((st) => {
						if (st) this.onCharacter(JSON.stringify(st));
					});
				}, 700);
			} else if (payment === "ritual") {
				this.log(`заклинание: ${name} — ритуал, ячейка не тратится`);
			}
			const damageParts = damagePartsFromSpellCard(card, rolls);
			const { total: tempHpTotal, formula: tempHpFormula } = temporaryHpFromSpellCard(card, rolls);
			const parts = rolls.map((r) => {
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
			if (tempHpTotal > 0) {
				const ccTemp = (this.app as unknown as { plugins?: { plugins?: Record<string, unknown> } })
					.plugins?.plugins?.["atlas-combat-companion"] as
					| { receiveFromBridge?: (e: Record<string, unknown>) => void }
					| undefined;
				ccTemp?.receiveFromBridge?.({
					attacker: char,
					abilityName: name,
					tempHpTotal,
					tempHpFormula: tempHpFormula || String(tempHpTotal),
					kind: "spell",
				});
				this.log(`заклинание → CC: ${char} — ${name}: временные HP ${tempHpTotal}`);
			}

			// Определяем бросок атаки и броски урона по spell.card (rollIndex), с эвристикой-фолбэком.
			let attackIdx: number | undefined =
				typeof card?.attack?.rollIndex === "number" ? card.attack.rollIndex : undefined;
			if (attackIdx !== undefined && !rolls[attackIdx]) attackIdx = undefined;
			if (attackIdx === undefined && !card?.attack && !card?.save) {
				const idx = rolls.findIndex((r) => {
					const rec = r.record;
					const notation = rec?.notation ?? rec?.formula ?? "";
					const text = `${r.display?.title ?? ""} ${r.display?.kindLabel ?? ""} ${rec?.meta?.title ?? ""} ${rec?.meta?.kind ?? ""}`;
					return /d20/i.test(notation) && !/спасброс|saving|проверк|check/i.test(text);
				});
				if (idx >= 0) attackIdx = idx;
			}
			const damageIdx = new Set<number>();
			if (card?.effects?.length) {
				for (const eff of card.effects) {
					if (eff?.kind === "damage" && typeof eff.rollIndex === "number" && rolls[eff.rollIndex]) {
						damageIdx.add(eff.rollIndex);
					}
				}
			} else if (!card && attackIdx !== undefined) {
				rolls.forEach((r, i) => {
					if (i === attackIdx) return;
					const notation = r.record?.notation ?? r.record?.formula ?? "";
					if (!/d20/i.test(notation)) damageIdx.add(i);
				});
			}
			const attackRoll = attackIdx !== undefined ? rolls[attackIdx] : undefined;
			const damageRolls = [...damageIdx].map((i) => rolls[i]).filter(Boolean);
			const damageTotal = damageRolls.reduce(
				(sum, r) => sum + (typeof r.record?.total === "number" ? r.record.total : 0),
				0,
			);
			const damageFormula = damageRolls
				.map((r) => r.record?.formula || r.record?.notation || "")
				.filter(Boolean)
				.join(" + ");
			const attackRec = attackRoll?.record;
			const attackNotation = attackRec?.notation ?? attackRec?.formula ?? "";
			const attackTotal = typeof attackRec?.total === "number" ? attackRec.total : 0;
			const attackD20s = d20sFromParts(attackRec?.parts);
			const attackNat = lssNat(attackD20s, attackNotation, attackTotal);
			const critThreshold = this.getCritThreshold(evt.characterId);
			const attackCrit =
				attackRoll?.display?.isCritHit === true ||
				(attackNat !== null && attackNat >= critThreshold && attackD20s.length > 0);

			// Лечение из заклинания: клик по токену — кому восстанавливать HP.
			// Работает во всех режимах, включая «Только Atlas» (нужен выбор цели для CC).
			if (isHealSpell && healTotal > 0) {
				const cc = (this.app as unknown as { plugins?: { plugins?: Record<string, unknown> } })
					.plugins?.plugins?.["atlas-combat-companion"] as
					| { receiveFromBridge?: (evt: Record<string, unknown>) => void }
					| undefined;
				if (cc?.receiveFromBridge) {
					cc.receiveFromBridge({ attacker: char, abilityName: name, healTotal, healFormula, healOnly: true, kind: "spell", targets: Math.max(healTargets, targetCount) });
				}
			}

			// AoE-заклинание: карточка spell.card (area/save/effects), иначе старый список по имени.
			const aoe = spellToAoeFromCard(evt.spell) ?? spellToAoe(name);
			if (aoe) {
				const dc = aoe.dc ?? this.settings.aoeDc?.[normName(name)] ?? this.settings.aoeDcDefault;
				const dmgTotal =
					damageRolls.length > 0
						? damageTotal
						: rolls.reduce((s, r) => s + (r.record?.total ?? 0), 0);
				const cc = (this.app as unknown as { plugins?: { plugins?: Record<string, unknown> } })
					.plugins?.plugins?.["atlas-combat-companion"] as
					| { receiveFromBridge?: (e: Record<string, unknown>) => void } | undefined;
				if (cc?.receiveFromBridge) {
					const isAtlasMode = this.settings.rollMode === "atlas";
					cc.receiveFromBridge({
						attacker: char, abilityName: name, kind: "spell", aoe: true,
						shape: aoe.shape, size: aoe.size, save: aoe.save, dc,
						width: aoe.width,
						damage: aoe.damage, type: aoe.type, half: aoe.half,
						// "Оба"/"LSS": урон и спас из LSS (урон приходит числом, спас вручную в LSS).
						// "Atlas": CC бросает урон и спас нативно сам.
						bridgeDmg: isAtlasMode ? undefined : (dmgTotal || undefined),
						bridgeSave: !isAtlasMode,
						damageParts,
					});
				}
				this.log(
					`AoE: ${char} — ${name} → ${aoe.shape} ${aoe.size} ft, спас ${aoe.save}, DC ${dc}` +
						`${aoe.damage ? `, урон ${aoe.damage}` : ""}`,
				);
			}

			// Обычное заклинание с атакой и/или уроном: передаём в CC пакетом «атака + урон».
			if (!isHealSpell && !aoe) {
				const cc = (this.app as unknown as { plugins?: { plugins?: Record<string, unknown> } })
					.plugins?.plugins?.["atlas-combat-companion"] as
					| { receiveFromBridge?: (e: Record<string, unknown>) => void } | undefined;
				if (cc?.receiveFromBridge) {
					if (attackRoll) {
						const payload: Record<string, unknown> = {
							attacker: char,
							abilityName: name,
							attackAbility: name,
							isAttack: true,
							total: attackTotal,
							nat: attackNat,
							crit: attackCrit,
							kind: "spell",
						};
						if (damageRolls.length > 0) {
							payload.damageTotal = damageTotal;
							payload.damageFormula = damageFormula || String(damageTotal);
						}
						if (damageParts.length > 0) payload.damageParts = damageParts;
						cc.receiveFromBridge(payload);
						this.log(
							`заклинание → CC: ${char} — ${name}: атака ${attackTotal}` +
								`${attackCrit ? " (КРИТ)" : ""}` +
								(damageRolls.length > 0 ? `, урон ${damageTotal}` : ""),
						);
					} else {
						const isMagicMissile = /волшебн[а-я]*\s*стрел|magic\s*missile/i.test(name);
						const dartCount = magicMissileDartCount(evt.spell);
						const effDamageRolls = isMagicMissile && rolls.length > 0 ? rolls : damageRolls;
						if (!card?.save && effDamageRolls.length > 0) {
							const effDamageTotal = effDamageRolls.reduce(
								(sum, r) => sum + (typeof r.record?.total === "number" ? r.record.total : 0),
								0,
							);
							const effDamageFormula = effDamageRolls
								.map((r) => r.record?.formula || r.record?.notation || "")
								.filter(Boolean)
								.join(" + ");
							const hitDamages: number[] = [];
							if (effDamageRolls.length > 1) {
								for (const r of effDamageRolls) {
									const t = Number(r.record?.total);
									if (Number.isFinite(t) && t > 0) hitDamages.push(t);
								}
							} else if (isMagicMissile) {
								const darts = magicMissileDartsFromRoll(effDamageRolls[0]);
								if (darts && darts.length > 1) {
									hitDamages.push(...darts);
								} else if (dartCount && dartCount > 1) {
									// LSS бросает только одну 1d4+M, хотя стрел несколько: первый результат берём из LSS,
									// остальные стрелы добирасываем по правилам отдельными d4 + M.
									const one = magicMissileSingleDart(effDamageRolls[0]);
									if (one) {
										hitDamages.push(one.total);
										for (let i = 1; i < dartCount; i++) {
											hitDamages.push(1 + Math.floor(Math.random() * 4) + one.mod);
										}
										this.log(
											`Волшебная стрела: LSS дал 1d4+${one.mod}=${one.total}, ` +
												`добрасываю остальные стрелы: ${hitDamages.slice(1).join(" + ")}`,
										);
									}
								}
							}
							const payload: Record<string, unknown> = {
								attacker: char,
								abilityName: name,
								damageTotal: effDamageTotal,
								damageFormula: effDamageFormula || String(effDamageTotal),
								damageOnly: true,
								kind: "spell",
							};
							if (damageParts.length > 0) payload.damageParts = damageParts;
							const multiHits = hitDamages.length > 1;
							if (multiHits) {
								payload.hitDamages = hitDamages;
								payload.damageTotal = hitDamages.reduce((sum, n) => sum + n, 0);
							}
							cc.receiveFromBridge(payload);
							this.log(
								`заклинание → CC: ${char} — ${name}: урон ${String(payload.damageTotal)}` +
									(multiHits
										? ` (${hitDamages.length} попаданий: ${hitDamages.join(" + ")})`
										: " (без атаки)"),
							);
						}
					}
				}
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

class LssRollModal extends Modal {
	private characterId: string;
	private intent: "" | "advantage" | "disadvantage" = "";
	private checkAbility = "str";
	private saveAbility = "str";
	private skillId = "";
	private weaponId = "";
	private formula = "";
	private refreshing = false;

	constructor(
		app: App,
		private plugin: LssAtlasBridgePlugin,
		characterId?: string,
	) {
		super(app);
		const ids = plugin.getKnownCharacterIds();
		this.characterId = characterId && ids.includes(characterId) ? characterId : ids[0] ?? "";
	}

	onOpen() {
		this.render();
		void this.refresh();
	}

	private async refresh() {
		if (!this.characterId || this.refreshing) return;
		this.refreshing = true;
		try {
			await this.plugin.refreshCharacterState(this.characterId);
			if (this.modalEl?.isConnected) this.render();
		} finally {
			this.refreshing = false;
		}
	}

	private skillOptions(snap: LssSnapshot | undefined): Array<{ id: string; label: string }> {
		const map = new Map<string, string>();
		for (const s of snap?.catalog?.skills ?? []) {
			if (s.id) map.set(s.id, s.name ?? s.id);
		}
		for (const s of snap?.skills ?? []) {
			if (s.id && !map.has(s.id)) map.set(s.id, s.label ?? s.name ?? s.id);
		}
		return [...map.entries()].map(([id, label]) => ({ id, label }));
	}

	private weaponOptions(snap: LssSnapshot | undefined): Array<{ id: string; label: string }> {
		const map = new Map<string, string>();
		const add = (a: LssAttackInfo) => {
			if (!a.id) return;
			const bonus = a.attackBonus != null ? ` (${a.attackBonus})` : "";
			map.set(a.id, `${a.name ?? a.id}${bonus}`);
		};
		for (const a of snap?.catalog?.attacks ?? []) add(a);
		for (const a of snap?.attacks ?? []) {
			if (a.id && !map.has(a.id)) add(a);
		}
		return [...map.entries()].map(([id, label]) => ({ id, label }));
	}

	private send(action: Record<string, unknown>, label: string) {
		if (!this.characterId) return;
		void this.plugin.sendLssCommand(this.characterId, action, label);
	}

	render() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("h2", { text: "Броски LSS из Atlas" });
		const ids = this.plugin.getKnownCharacterIds();
		if (ids.length === 0) {
			contentEl.createEl("p", {
				text: "Подключитесь к комнате LSS и дождитесь состава персонажей (roster).",
			});
			return;
		}
		if (!ids.includes(this.characterId)) this.characterId = ids[0];
		const state = this.plugin.getCachedCharacterState(this.characterId);
		const snap = state?.snapshot;
		const noActions = Array.isArray(state?.actions) && state.actions.length === 0;

		new Setting(contentEl)
			.setName("Персонаж LSS")
			.setDesc(
				state
					? `Класс: ${snap?.class ?? "?"}, уровень: ${snap?.level ?? "?"}. ` +
							(noActions ? "Лист не принимает команды (actions пуст)." : "Можно отправлять броски.")
					: "Снимок ещё не получен — нажмите «Обновить».",
			)
			.addDropdown((d) => {
				for (const id of ids) d.addOption(id, `${this.plugin.getCharacterName(id)} [${id}]`);
				d.setValue(this.characterId);
				d.onChange((v) => {
					this.characterId = v;
					this.skillId = "";
					this.weaponId = "";
					void this.refresh();
				});
			})
			.addButton((b) => b.setButtonText("Обновить").onClick(() => void this.refresh()));

		const abilityOptions = ABILITY_KEYS.map((key) => ({
			value: key,
			label: snap?.attributes?.[key]?.label ?? ABILITY_LABELS[key] ?? key,
		}));
		const skills = this.skillOptions(snap);
		const weapons = this.weaponOptions(snap);
		if (!skills.some((s) => s.id === this.skillId)) this.skillId = skills[0]?.id ?? "";
		if (!weapons.some((w) => w.id === this.weaponId)) this.weaponId = weapons[0]?.id ?? "";

		new Setting(contentEl)
			.setName("Режим броска")
			.setDesc("Преимущество/помеха учитывается командами проверок, спасбросков, навыков, инициативы и атаки.")
			.addDropdown((d) =>
				d
					.addOptions({
						"": "Как в листе",
						advantage: "Преимущество",
						disadvantage: "Помеха",
					})
					.setValue(this.intent)
					.onChange((v) => {
						this.intent = v as "" | "advantage" | "disadvantage";
					}),
			);

		contentEl.createEl("h3", { text: "Проверки, спасброски и инициатива" });
		new Setting(contentEl)
			.setName("Проверка характеристики")
			.addDropdown((d) => {
				for (const o of abilityOptions) d.addOption(o.value, o.label);
				d.setValue(this.checkAbility);
				d.onChange((v) => {
					this.checkAbility = v;
				});
			})
			.addButton((b) =>
				b.setButtonText("Бросить").onClick(() => {
					const label = abilityOptions.find((o) => o.value === this.checkAbility)?.label ?? this.checkAbility;
					this.send(
						{
							type: "ability.check.roll",
							ability: this.checkAbility,
							...(this.intent ? { intent: this.intent } : {}),
						},
						`проверка ${label}`,
					);
				}),
			);

		new Setting(contentEl)
			.setName("Спасбросок")
			.addDropdown((d) => {
				for (const o of abilityOptions) d.addOption(o.value, o.label);
				d.setValue(this.saveAbility);
				d.onChange((v) => {
					this.saveAbility = v;
				});
			})
			.addButton((b) =>
				b.setButtonText("Бросить").onClick(() => {
					const label = abilityOptions.find((o) => o.value === this.saveAbility)?.label ?? this.saveAbility;
					this.send(
						{
							type: "ability.save.roll",
							ability: this.saveAbility,
							...(this.intent ? { intent: this.intent } : {}),
						},
						`спасбросок ${label}`,
					);
				}),
			);

		new Setting(contentEl)
			.setName("Инициатива")
			.setDesc("Бросок инициативы по данным листа LSS.")
			.addButton((b) =>
				b.setButtonText("Бросить инициативу").onClick(() =>
					this.send(
						{
							type: "initiative.roll",
							...(this.intent ? { intent: this.intent } : {}),
						},
						"инициатива",
					),
				),
			);

		new Setting(contentEl)
			.setName("Проверка навыка")
			.setDesc(skills.length === 0 ? "В снимке нет списка навыков — обновите снимок." : "Навык из снимка персонажа.")
			.addDropdown((d) => {
				for (const s of skills) d.addOption(s.id, s.label);
				if (skills.length === 0) d.addOption("", "—");
				d.setValue(this.skillId);
				d.onChange((v) => {
					this.skillId = v;
				});
			})
			.addButton((b) => {
				b.setButtonText("Бросить");
				if (!skills.length) b.setDisabled(true);
				b.onClick(() => {
					const label = skills.find((s) => s.id === this.skillId)?.label ?? this.skillId;
					this.send(
						{
							type: "skill.check.roll",
							skillId: this.skillId,
							...(this.intent ? { intent: this.intent } : {}),
						},
						`навык ${label}`,
					);
				});
			});

		contentEl.createEl("h3", { text: "Оружие" });
		new Setting(contentEl)
			.setName("Оружие из листа")
			.setDesc(weapons.length === 0 ? "В снимке нет оружия — обновите снимок." : "Атака и урон оружием по правилам LSS.")
			.addDropdown((d) => {
				for (const w of weapons) d.addOption(w.id, w.label);
				if (weapons.length === 0) d.addOption("", "—");
				d.setValue(this.weaponId);
				d.onChange((v) => {
					this.weaponId = v;
				});
			});
		new Setting(contentEl)
			.setName("Броски оружием")
			.addButton((b) => {
				b.setButtonText("Атака");
				if (!weapons.length) b.setDisabled(true);
				b.onClick(() => {
					const label = weapons.find((w) => w.id === this.weaponId)?.label ?? this.weaponId;
					this.send(
						{
							type: "weapon.attack.roll",
							weaponId: this.weaponId,
							...(this.intent ? { intent: this.intent } : {}),
						},
						`атака ${label}`,
					);
				});
			})
			.addButton((b) => {
				b.setButtonText("Урон");
				if (!weapons.length) b.setDisabled(true);
				b.onClick(() => {
					const label = weapons.find((w) => w.id === this.weaponId)?.label ?? this.weaponId;
					this.send(
						{ type: "weapon.damage.roll", weaponId: this.weaponId, critical: false },
						`урон ${label}`,
					);
				});
			})
			.addButton((b) => {
				b.setButtonText("Крит. урон");
				if (!weapons.length) b.setDisabled(true);
				b.onClick(() => {
					const label = weapons.find((w) => w.id === this.weaponId)?.label ?? this.weaponId;
					this.send(
						{ type: "weapon.damage.roll", weaponId: this.weaponId, critical: true },
						`критический урон ${label}`,
					);
				});
			});

		contentEl.createEl("h3", { text: "Дайсница LSS" });
		new Setting(contentEl)
			.setName("Формула")
			.setDesc("Например: 2d6+3, 1d20+5 или 4d6kh3.")
			.addText((t) =>
				t
					.setPlaceholder("2d6+3")
					.setValue(this.formula)
					.onChange((v) => {
						this.formula = v;
					}),
			);
		new Setting(contentEl)
			.setName("Команды дайсницы")
			.addButton((b) =>
				b.setButtonText("Бросить").onClick(() => {
					const formula = this.formula.trim();
					if (!formula) {
						new Notice("Введите формулу броска.");
						return;
					}
					this.send({ type: "dice.roll", formula }, `формула ${formula}`);
				}),
			)
			.addButton((b) =>
				b.setButtonText("Подставить в дайсницу").onClick(() => {
					const formula = this.formula.trim();
					if (!formula) {
						new Notice("Введите формулу броска.");
						return;
					}
					this.send({ type: "dice.formula.set", formula }, `формула в дайсницу ${formula}`);
				}),
			)
			.addButton((b) =>
				b.setButtonText("Очистить дайсницу").onClick(() =>
					this.send({ type: "dice.formula.clear" }, "очистка дайсницы LSS"),
				),
			);
	}

	onClose() {
		this.contentEl.empty();
	}
}

class SyncReportModal extends Modal {
	constructor(
		app: App,
		private readonly report: string,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl("h2", { text: "Проверка синхронизации" });
		const pre = contentEl.createEl("pre", { text: this.report });
		pre.style.whiteSpace = "pre-wrap";
		pre.style.maxHeight = "50vh";
		pre.style.overflowY = "auto";
		pre.style.fontSize = "12px";
		pre.style.userSelect = "text";
		const row = contentEl.createDiv();
		row.style.display = "flex";
		row.style.gap = "8px";
		row.style.marginTop = "12px";
		const copy = row.createEl("button", { text: "Скопировать отчёт" });
		copy.addEventListener("click", () => {
			void navigator.clipboard.writeText(this.report);
			new Notice("Отчёт скопирован.");
		});
		const close = row.createEl("button", { text: "Закрыть" });
		close.addEventListener("click", () => this.close());
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

class HpMismatchModal extends Modal {
	private decided = false;
	constructor(
		app: App,
		private readonly item: HpMismatchItem,
		private readonly onChoice: (choice: "lss" | "atlas" | "later") => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl("h2", { text: "HP расходятся после переподключения" });
		contentEl.createEl("p", { text: `Персонаж «${this.item.name}».` });
		const l = this.item.lss;
		const a = this.item.atlas;
		contentEl.createEl("p", {
			text: `LSS: ${l.current}/${l.max}${l.temp > 0 ? ` · temp ${l.temp}` : ""}`,
		});
		contentEl.createEl("p", {
			text: `Atlas: ${a.current}/${a.max}${a.temp > 0 ? ` · temp ${a.temp}` : ""}`,
		});
		contentEl.createEl("p", { text: "Какое значение принять? Максимум HP всегда берётся из LSS." });
		const row = contentEl.createDiv();
		row.style.display = "flex";
		row.style.gap = "8px";
		row.style.marginTop = "12px";
		const addBtn = (label: string, choice: "lss" | "atlas" | "later", cta = false) => {
			const b = row.createEl("button", { text: label });
			if (cta) b.addClass("mod-cta");
			b.addEventListener("click", () => {
				this.decided = true;
				this.close();
				this.onChoice(choice);
			});
		};
		addBtn("Принять LSS", "lss", true);
		addBtn("Принять Atlas", "atlas");
		addBtn("Позже", "later");
	}

	onClose(): void {
		this.contentEl.empty();
		if (!this.decided) {
			this.decided = true;
			this.onChoice("later");
		}
	}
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

		// === Синхронизация HP: связи персонаж LSS ↔ токен Atlas ===
		const linksHeading = new Setting(containerEl)
			.setName("Синхронизация HP: связи персонажей")
			.setDesc("Персонаж LSS ↔ токен AtlasVTT. Автопривязка — только при однозначном совпадении имени; при сомнении свяжите вручную.")
			.setHeading()
			.addButton((b) => b.setButtonText("Обновить список").onClick(() => this.display()))
			.addButton((b) =>
				b.setButtonText("Броски в LSS").onClick(() => this.plugin.openLssRollPanel()),
			)
			.addButton((b) =>
				b.setButtonText("Сверить HP с LSS").onClick(() => {
					this.plugin.reconcileHpWithLss();
					new Notice("Сверка HP с LSS запущена — расхождения покажутся диалогом.");
				}),
			)
			.addButton((b) =>
				b.setButtonText("Проверить синхронизацию").onClick(() => {
					void this.plugin.checkSynchronizationNow();
				}),
			);
		linksHeading.controlEl.style.display = "flex";
		linksHeading.controlEl.style.flexDirection = "column";
		linksHeading.controlEl.style.alignItems = "stretch";
		linksHeading.controlEl.style.gap = "6px";
		for (const btn of Array.from(linksHeading.controlEl.querySelectorAll("button"))) {
			btn.style.width = "100%";
			btn.style.marginLeft = "0";
		}

		new Setting(containerEl)
			.setName("HP LSS → Atlas")
			.setDesc("Применять HP и временные HP из снимков LSS к связанным токенам Atlas. Снимки читаются всегда; выключение останавливает только запись в Atlas.")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.hpSyncLssToAtlas)
					.onChange(async (v) => {
						this.plugin.settings.hpSyncLssToAtlas = v;
						await this.plugin.saveSettings();
						this.plugin.log(`hp → Atlas: синхронизация ${v ? "включена" : "выключена"}`);
						if (v) {
							for (const characterId of Object.keys(this.plugin.settings.hpLinks)) {
								this.plugin.applyLastLssHpToAtlas(characterId);
							}
						}
					}),
			);

		new Setting(containerEl)
			.setName("HP Atlas → LSS")
			.setDesc("Отправлять изменения HP и временных HP токенов Atlas в лист LSS командами health.damage / health.heal / hp.temp.set. При выключенном тумблере дельты не отправляются, но связь и снимки читаются.")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.hpSyncAtlasToLss)
					.onChange(async (v) => {
						this.plugin.settings.hpSyncAtlasToLss = v;
						await this.plugin.saveSettings();
						this.plugin.log(`hp ← Atlas: синхронизация ${v ? "включена" : "выключена"}`);
					}),
			);

		const extraSync = containerEl.createEl("details");
		extraSync.createEl("summary", { text: "Дополнительные синхронизации" });
		extraSync.style.margin = "6px 0 12px";
		const extraSyncEl = extraSync.createDiv();
		extraSyncEl.style.marginTop = "6px";

		new Setting(extraSyncEl)
			.setName("Синхронизировать ячейки заклинаний (LSS → Atlas Statblock)")
			.setDesc("Записывает трату ячеек из снимка LSS в поле cast_level статблока Atlas (used). В обратную сторону Character API менять ячейки не умеет.")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.syncSpellSlots)
					.onChange(async (v) => {
						this.plugin.settings.syncSpellSlots = v;
						await this.plugin.saveSettings();
						this.plugin.log(`ячейки: LSS → Atlas Statblock ${v ? "включено" : "выключено"}`);
					}),
			);

		new Setting(extraSyncEl)
			.setName("Синхронизировать состояния")
			.setDesc("Состояния токенов Atlas и листа LSS (стандартные dnd5e-* сопоставляются автоматически).")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.syncConditions)
					.onChange(async (v) => {
						this.plugin.settings.syncConditions = v;
						await this.plugin.saveSettings();
						this.plugin.log(`состояния: синхронизация ${v ? "включена" : "выключена"}`);
					}),
			);

		new Setting(extraSyncEl)
			.setName("Соответствие состояний")
			.setDesc("Пары AtlasID=код LSS через запятую (например uuid=prone или uuid=exhaustion). Стандартные dnd5e-* работают без настройки.")
			.addText((t) =>
				t
					.setPlaceholder("uuid=prone, dnd5e-prone=prone")
					.setValue(
						Object.entries(this.plugin.settings.conditionMap ?? {})
							.map(([id, code]) => `${id}=${code}`)
							.join(", "),
					)
					.onChange(async (v) => {
						const map: Record<string, string> = {};
						for (const part of v.split(",")) {
							const [id, code] = part.split("=").map((x) => x.trim());
							if (!id || !code) continue;
							if (this.plugin.isSupportedConditionMapCode(code)) map[id] = code;
						}
						this.plugin.settings.conditionMap = map;
						await this.plugin.saveSettings();
					}),
			);

		const atlasTokens = this.plugin.getAtlasTokens();
		const selectedTokens = this.plugin.getSelectedAtlasTokens();
		const selectedLabel =
			selectedTokens.length === 1
				? `${selectedTokens[0].name ?? "?"} [${selectedTokens[0].id}]`
				: selectedTokens.length === 0
					? "ничего не выбрано"
					: `выбрано объектов: ${selectedTokens.length}`;
		const selectHint = containerEl.createEl("p");
		selectHint.style.color = "var(--text-muted)";
		selectHint.style.fontSize = "12px";
		selectHint.style.margin = "0 0 8px";
		selectHint.textContent = `Выбрано в Atlas: ${selectedLabel}. Выберите один токен на карте и нажмите «Связать с выбранным».`;

		const characterIds = this.plugin.getKnownCharacterIds();
		if (characterIds.length === 0) {
			const empty = containerEl.createEl("p", {
				text: "Персонажи появятся после подключения комнаты LSS (событие roster).",
			});
			empty.style.color = "var(--text-muted)";
			empty.style.fontSize = "12px";
		} else {
			const tableWrap = containerEl.createDiv({ cls: "lss-links-table-wrap" });
			const table = tableWrap.createEl("table", { cls: "lss-links-table" });
			const headerRow = table.createEl("thead").createEl("tr");
			for (const text of ["Персонаж LSS", "Токен Atlas", "Статблок", "Рес.", "Монеты", "Карта", "Портрет", "Крит", "Действия"]) {
				headerRow.createEl("th", { text });
			}
			const tbody = table.createEl("tbody");
			for (const characterId of characterIds) {
				const link = this.plugin.settings.hpLinks[characterId];
				const token = link ? atlasTokens.get(link.tokenId) : undefined;
				const name = this.plugin.getCharacterName(characterId);
				const critThreshold = this.plugin.getCritThreshold(characterId);
				const tr = tbody.createEl("tr");
				const addCell = () => tr.createEl("td");

				const nameCell = addCell();
				nameCell.createEl("div", { text: name });
				nameCell.createEl("div", { text: characterId, cls: "lss-links-muted" });

				const tokenCell = addCell();
				if (!link) {
					tokenCell.createEl("div", { text: "не связан", cls: "lss-links-muted" });
				} else if (token) {
					tokenCell.createEl("div", { text: token.name ?? "?" });
					tokenCell.createEl("div", { text: link.tokenId, cls: "lss-links-muted", attr: { title: link.tokenId } });
				} else {
					tokenCell.createEl("div", { text: "не найден", cls: "lss-links-error" });
					tokenCell.createEl("div", {
						text: `${link.tokenId} (сирота)`,
						cls: "lss-links-muted lss-links-error-id",
						attr: { title: link.tokenId },
					});
				}

				const statblockCell = addCell();
				const statblockPath = link ? (link.statblockPath ?? token?.statblockPath ?? "") : "";
				if (statblockPath) {
					const statblockName = statblockPath.split(/[\\/]/).pop() || statblockPath;
					const statblockEl = statblockCell.createEl("div", { text: statblockName });
					statblockEl.title = statblockPath;
					statblockCell.title = statblockPath;
				} else {
					statblockCell.textContent = "—";
				}

				for (const [key, title, hint] of [
					["resources", "Синхронизировать ресурсы", "индивидуально для персонажа"],
					["coins", "Синхронизировать монеты", "индивидуально для персонажа"],
					["sheet", "Синхронизировать карточку", "индивидуально для персонажа"],
					["portrait", "Синхронизировать портрет", "индивидуально для персонажа"],
				] as const) {
					const cell = addCell();
					const cb = cell.createEl("input");
					cb.type = "checkbox";
					cb.checked = link ? this.plugin.getLinkSync(characterId, key) : false;
					cb.disabled = !link;
					cb.title = `${title} (${hint})`;
					cb.addEventListener("change", () => {
						this.plugin.setLinkSync(characterId, key, cb.checked);
					});
				}

				const critCell = addCell();
				const critSelect = critCell.createEl("select", { cls: "lss-links-crit-select" });
				for (const [value, label] of [["20", "20"], ["19", "19–20"], ["18", "18–20"]] as const) {
					const opt = critSelect.createEl("option", { text: label });
					opt.value = value;
				}
				critSelect.value = String(critThreshold);
				critSelect.addEventListener("change", () => {
					this.plugin.setCritThreshold(characterId, Number(critSelect.value));
					this.display();
				});

				const actionsCell = addCell();
				const actions = actionsCell.createDiv({ cls: "lss-links-actions" });
				const rollBtn = actions.createEl("button", { text: "Броски…" });
				rollBtn.addEventListener("click", () => this.plugin.openLssRollPanel(characterId));
				const linkBtn = actions.createEl("button", { text: "Связать с выбранным" });
				linkBtn.addEventListener("click", () => {
					const selected = this.plugin.getSelectedAtlasTokens();
					if (selected.length !== 1) {
						new Notice(
							selected.length === 0
								? "В Atlas ничего не выбрано: выберите один токен на карте."
								: "В Atlas выбрано несколько объектов: оставьте один токен.",
						);
						return;
					}
					if (this.plugin.linkCharacterToToken(characterId, selected[0])) this.display();
				});
				const unlinkBtn = actions.createEl("button", { text: "Отвязать" });
				unlinkBtn.disabled = !link;
				unlinkBtn.addEventListener("click", () => {
					if (!link) return;
					this.plugin.unlinkCharacter(characterId);
					this.display();
				});
			}
		}

		new Setting(containerEl)
			.setName("Обратная связь")
			.setHeading();

		new Setting(containerEl)
			.setName("Сообщить об ошибке или предложить улучшение")
			.setDesc(
				"Откроет страницу создания обращения в GitHub (HarrowedSpectre/atlas-lss-bridge) с заполненным текстом. Ошибка получает метку bug, запрос на улучшение — enhancement.",
			)
			.addButton((b) =>
				b.setButtonText("Обратная связь").setCta().onClick(() => {
					new FeedbackModal(this.app, this.plugin.manifest).open();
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
				b.setButtonText("Экспортировать лог")
				.onClick(() => {
					void this.plugin.exportLogToFile();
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
