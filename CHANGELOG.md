# LSS → Atlas Bridge — история изменений / Changelog

## 0.5.3 - 2027-01-01

**RU**
- Регистрация в окне обновлений Atlas (Update Hub): `api.companions.signIn` с заметками релизов до установленной версии.
- Обработка событий жизненного цикла Atlas: `atlas-vtt:api-ready` / `atlas-vtt:api-unload` (перерегистрация в Update Hub и пересканирование сцен).

**EN**
- Registration in the Atlas Update Hub: `api.companions.signIn` with release notes up to the installed version.
- Atlas lifecycle event handling: `atlas-vtt:api-ready` / `atlas-vtt:api-unload` (re-registration in Update Hub and scene rescan).

## 0.5.2 - 2026-12-27

**RU**
- В «Дополнительных синхронизациях» убраны дублирующие общие тумблеры карточки, портрета, ресурсов и монет — они настраиваются по персонажу в таблице связей.
- Все переключатели синхронизации по умолчанию выключены.

**EN**
- Removed duplicate global toggles for character sheet, portrait, resources and coins from "Additional synchronizations" — these are configured per character in the links table.
- All sync toggles are off by default.

## 0.5.1 - 2026-12-27

**RU**
- Добавлена форма обратной связи в настройках: ошибка открывает GitHub Issue с меткой `bug`, запрос на улучшение — с меткой `enhancement`.
- Сведения об окружении в обращении можно отключать; в них добавлена проверка версии Atlas VTT.
- Таблица связей персонажей стала шире и компактнее.
- Исправлено отображение чисел в закрытом списке «Крит».

**EN**
- Added a feedback form in settings: a bug report opens a GitHub Issue labelled `bug`, a feature request — labelled `enhancement`.
- Environment details in the report can be disabled; an Atlas VTT version check was added to them.
- The character links table is now wider and more compact.
- Fixed number display in the collapsed "Crit" list.

## 0.5.0 - 2026-12-25

**RU**
- Синхронизация пользовательских ресурсов LSS ↔ Atlas (`lss_resources`) и монет LSS → Atlas (`lss_coins`), карточки персонажа и портрета, индивидуальные переключатели по персонажу.
- Диагностика (статус-бар, проверка синхронизации, экспорт журнала).
- Передача в CC-ru типов урона по частям, временных HP и оплаты заклинаний.

**EN**
- Sync of custom LSS ↔ Atlas resources (`lss_resources`) and LSS → Atlas coins (`lss_coins`), character sheet and portrait, per-character toggles.
- Diagnostics (status bar, sync check, log export).
- Passing per-part damage types, temporary HP and spell payments to CC-ru.

## 0.4.0 - 2026-12-23

**RU**
- Двусторонняя синхронизация HP и временных HP с независимыми тумблерами **HP LSS → Atlas** и **HP Atlas → LSS**.
- Синхронизация состояний и истощения в обе стороны.
- Односторонняя синхронизация ячеек заклинаний **LSS → Atlas Statblock** (`cast_level.used`).
- Таблица связей персонажей LSS с токенами и статблоками Atlas.

**EN**
- Two-way HP and temporary HP sync with independent toggles **HP LSS → Atlas** and **HP Atlas → LSS**.
- Two-way conditions and exhaustion sync.
- One-way spell slot sync **LSS → Atlas Statblock** (`cast_level.used`).
- Table linking LSS characters to Atlas tokens and statblocks.

## 0.3.1 - 2026-12-17

**RU**
- Настройки: пустой `ext_room_id`, автоподключение по умолчанию выключено, секция управления соединением под кодом комнаты, кнопка копирования журнала.

**EN**
- Settings: empty `ext_room_id`, auto-connect off by default, connection management section below the room code, log copy button.

## 0.3.0 - 2026-12-16

**RU**
- Внешние броски (rollExecutor): мост выполняет броски LSS костями Atlas и возвращает грани в лист.
- Критические попадания и массовое лечение (до 6 целей).
- Режим отображения зафиксирован на «Внешние броски».

**EN**
- External rolls (rollExecutor): the bridge performs LSS rolls with Atlas dice and returns the faces to the character sheet.
- Critical hits and mass healing (up to 6 targets).
- Display mode fixed to "External rolls".

## 0.2.0 - 2026-12-16

**RU**
- AoE-заклинания из LSS («Огненный шар», «Конус холода») через Atlas Combat Companion.
- Настройки `aoeDc` и `aoeDcDefault`.

**EN**
- AoE spells from LSS ("Fireball", "Cone of Cold") via Atlas Combat Companion.
- `aoeDc` and `aoeDcDefault` settings.
