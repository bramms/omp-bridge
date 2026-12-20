# Gemini App (4 Neon, Helium, Flash-Lite) в Oh My Pi

Провайдер `gemini-app` у списку моделей OMP надсилає запити до локального
`gemini-app2api`. Шлюз використовує квоту застосунку Gemini (Gemini App) акаунта
Google AI Pro. Ця квота окрема від Antigravity (`agy`): 5-годинне й тижневе вікна
шлюз показує в адмінпанелі. Для проби виберіть один власний акаунт, на якому Gemini
4 Neon уже відповідає в Gemini Web.

| Модель OMP | Режим Gemini App | Контекст / вихід | Перевірка 2026-12-20 (AI Pro, шлюз 1.18.0) |
| --- | --- | --- | --- |
| `gemini-app/gemini-neon` | Pro | 256 000 / 16 384 | відповідає |
| `gemini-app/gemini-helium` | Fast (Helium) | 256 000 / 16 384 | відповідає |
| `gemini-app/gemini-helium-low` | Fast, мислення завжди рівня 1 | 128 000 / 16 384 | відповідає |
| `gemini-app/gemini-flash-lite` | Flash-Lite (режим 6, може бути Auto) | 128 000 / 8 192 | відповідає |
| `gemini-carbon` | Ultra | 256 000 | на Pro шлюз відповідає `MODEL_DOWNGRADE_REJECTED`, тому в розширенні його немає |

Старий ідентифікатор `gemini-hydrogen` шлюз приймає як синонім `gemini-helium`.
Контекст узято з `/v1/models` шлюзу: це рекомендований бюджет із запасом. Ближче до
512 000 Google мовчки відкидає кінець запиту.

**Effort.** Шлюз переводить `reasoning_effort` у рівень мислення Gemini:
`low` дає рівень 1, а `medium`, `high` і `xhigh` дають рівень 2 (розширене
синхронне мислення, типове). OMP надсилає `off` і `minimal` як `low`. Отже,
на практиці є два режими: `--thinking low` і все від `medium` вгору.
`gemini-helium-low` шлюз завжди тримає на рівні 1 і effort ігнорує.
Справжній рівень шлюз повертає в заголовку `X-Thinking-Level`.

**Історія Gemini.** Починаючи з 1.18.0, явні моделі (Neon, Helium, Carbon) не
працюють у тимчасовому чаті: інакше Google підміняє модель на Auto. Тому кожен
запит зберігається в історії Gemini (Gemini Apps Activity) акаунта, і для акаунта
вона має бути увімкнена. Коли історію вимкнено, шлюз відповідає
`MODEL_DOWNGRADE_REJECTED`. Підключайте лише окремі акаунти для цієї роботи.
Автовидалення історії налаштовується в Google My Activity.

**Обмеження.** `temperature` і `max_tokens` шлюз приймає для сумісності, але не
застосовує. Інструменти йдуть через його текстовий протокол (`toolProtocol: prompt`),
а не через нативний function calling. Це неофіційний проєкт, який говорить
внутрішнім протоколом споживчого застосунку Gemini: Google може обмежити такий
акаунт, тому не підключайте основний акаунт.

## 1. Запустити шлюз на SILENT

Запустіть із кореня репозиторію в Bash. Compose використовує `gemini-app2api`
версії `1.18.0`, окремий том і два порти на loopback. Оновлення зі старішої версії
зберігає том, акаунти й ключі: змініть тег образу і повторіть `up -d`, старий образ
потім видаліть (`docker image rm ghcr.io/shawtim/gemini-app2api:<стара версія>`).
Локальні латки для 1.14.2 (поле 26, атрибуція Helium, синонім `gemini-helium`) з
1.18.0 не потрібні: їх замінили виправлення upstream #54–#56.

Compose вмикає `GATEWAY_AUTOMATIC_RECOVERY`: порожню відповідь Google, обрив з'єднання
або вичерпану квоту шлюз повторює на іншому акаунті пулу (до 4 спроб у межах таймауту).
Без цього довгі цикли агента OMP обриваються на `GENERATION_FAILED`, коли Google раз
повертає порожню відповідь. Таймаут запиту (типово 180 с) великим рев'ю замалий:
підніміть його в адмінпанелі (**Settings**) або `PATCH /admin/api/settings` з
`{"timeoutMs": 600000}`.

```bash
umask 077
gemini_state="$HOME/.config/omp-gemini-neon"
install -d -m 700 "$gemini_state"
if [ ! -e "$gemini_state/gateway.env" ]; then
  gemini_password=$(openssl rand -hex 24) || exit 1
  printf 'GATEWAY_ADMIN_PASSWORD=%s\n' "$gemini_password" > "$gemini_state/gateway.env"
  unset gemini_password
fi
docker compose --env-file "$gemini_state/gateway.env" -f deploy/gemini/compose.yaml up -d
curl -fsS http://127.0.0.1:18989/health
```

З Mac відкрийте SSH-тунель і залиште його активним під час входу.

```bash
ssh -o ExitOnForwardFailure=yes -N \
  -L 127.0.0.1:18989:127.0.0.1:18989 -L 127.0.0.1:18765:127.0.0.1:18765 silent
```

У [локальній адмінпанелі](http://127.0.0.1:18989/admin/) увійдіть із паролем із
`~/.config/omp-gemini-neon/gateway.env` на SILENT. У **Accounts** підключіть лише
обраний акаунт через **Google sign-in** і натисніть **Test**. У **API keys**
створіть ключ клієнта для `gemini-neon`, якщо інтерфейс пропонує обмеження за
моделлю. Список у **Accounts** показує профілі цього шлюзу.

Без тунелю й браузера на SILENT акаунт можна додати з термінала: шлюз покаже
адресу входу Google, а адресу, на якій зупинився браузер, треба вставити назад.

```bash
docker exec -it omp-gemini-neon-gateway-1 node bin/gemini-gateway login
```

[Реліз gemini-app2api 1.18.0](https://github.com/ShawTim/gemini-app2api/releases/tag/v1.18.0) · [Налаштування шлюзу](https://github.com/ShawTim/gemini-app2api/blob/main/docs/OPERATIONS.md)

## 2. Перевірити Neon і завантажити модель в OMP

На SILENT введіть створений ключ у Bash без виведення на екран.

```bash
read -r -s -p 'Gemini gateway key: ' GEMINI_GATEWAY_KEY
printf '\n'
export GEMINI_GATEWAY_KEY

printf 'header = "Authorization: Bearer %s"\n' "$GEMINI_GATEWAY_KEY" |
  curl --config - --fail-with-body -sSN --max-time 240 -D - \
    -H 'Content-Type: application/json' \
    --data '{"model":"gemini-neon","messages":[{"role":"user","content":"Reply exactly NEON_OK."}],"stream":true}' \
    http://127.0.0.1:18989/v1/chat/completions
```

Очікуйте SSE із `NEON_OK`, фінальний `finish_reason: stop` та `data: [DONE]`.
Шлюз перевіряє атрибуцію Neon у відповіді Gemini App. При помилці entitlement
або `MODEL_DOWNGRADE_REJECTED` перевірте акаунт у Gemini Web та результат
**Accounts → Test**. `/v1/models` показує каталог шлюзу.

```bash
omp -e "$PWD/gemini-neon.mjs" --model gemini-app/gemini-neon
```

Швидша й удвічі дешевша за квотою модель для дрібних задач — `--model gemini-app/gemini-helium`;
ще дешевша — `gemini-app/gemini-helium-low`.

Для одночасного доступу до Zen/Go додайте `-e "$PWD/extension.mjs"` до команди
запуску. Перевірте `gemini-app/gemini-neon` у `/model`. Для тесту інструментів
скористайтеся тимчасовим файлом і обмежте виклики наявним тестовим розширенням.

```bash
(
  bridge_dir="$PWD"
  probe_dir=$(mktemp -d) || exit 1
  trap 'rm -rf -- "$probe_dir"' EXIT
  printf 'NEON_TOOL_OK\n' > "$probe_dir/sample.txt"
  touch "$probe_dir/allow-edit"
  printf 'retry:\n  modelFallback: false\n  maxRetries: 0\n' > "$probe_dir/probe.yml"
  OMP_PROBE_DIR="$probe_dir" PI_CODING_AGENT_DIR="$probe_dir/agent" \
    omp --cwd "$probe_dir" --no-session --offline --no-context-files \
    --no-extensions --no-lsp --tools read --approval-mode yolo \
    --config "$probe_dir/probe.yml" \
    -e "$bridge_dir/gemini-neon.mjs" -e "$bridge_dir/deploy/omp-probe-guard.mjs" \
    --model gemini-app/gemini-neon --smol gemini-app/gemini-neon --thinking low \
    -p 'Use the read tool to read sample.txt, then reply with the exact content.'
)
```

Успішний тест показує один виклик `read` і фінальну відповідь `NEON_TOOL_OK`.
Ліміти контексту в розширенні взяті з `/v1/models` шлюзу 1.18.0.
`maxTokens` слугує підказкою для OMP: шлюз приймає `max_tokens` лише для сумісності.

[API шлюзу](https://github.com/ShawTim/gemini-app2api/blob/main/docs/API_SUPPORT.md)

## Виклик інструментів OMP із Gemini Web через MCP

Це зворотний напрямок: не OMP кличе Gemini, а Gemini Web кличе інструменти OMP.
Він робить вхід з інтернету до агента, тож тримайте його вимкненим, коли не
користуєтесь (`tailscale funnel status`, `tailscale funnel --https=443 off`).
Цей напрямок доступний через **Connected Apps → Add a custom app**. Google
вказує вимоги до регіону, типу акаунта, мови й історії. Почніть з ізольованої
тестової машини та endpoint, який повертає один нешкідливий інструмент читання.
`a2mcp` передає реєстр інструментів із запущеної OMP-сесії та додає `xfer_*`.
Для публічного тесту ставте перед ним MCP-сервер, який віддає лише дозволений
інструмент і перевіряє його аргументи. OAuth контролює доступ клієнта до endpoint.

1. Увімкніть HTTPS та Funnel на тестовому вузлі. Публічну адресу визначайте
   `tailscale status --json | jq -er '.Self.DNSName | strings | rtrimstr(".") | select(length > 0)'`.
   Перед запуском перевірте `tailscale funnel status`, щоб використати вільний listener.
2. Якщо тестовий backend використовує `a2mcp`, залиште `host` рівним `127.0.0.1`,
   зафіксуйте `port: 38239` і перевірте фактичний порт після перезапуску OMP.
   Оновлюйте `a2mcp.json` через тимчасовий файл у тому самому каталозі з правами
   `0600`. Замінюйте оригінал лише після успішного запису `jq`. Для читання токена
   використайте `jq -er '.token | strings | select(length >= 32)'` і передайте
   значення як змінну середовища без друку в термінал.
3. Для `mcp-oauth-gateway` використайте образ `ghcr.io/xnyzer/mcp-oauth-gateway:0.5.0`
   з `EXTERNAL_URL=https://<домен-Funnel>`, `NO_AUTO_TLS=true` та
   `LISTEN=127.0.0.1:18082`. Задайте bcrypt `PASSWORD_HASH`, збережіть стан `/data`
   між перезапусками й передайте шлюзу URL обмеженого MCP endpoint. Якщо цей
   endpoint використовує Bearer, додайте `PROXY_BEARER_TOKEN`. Для Docker із
   `--network host` на Linux loopback хоста доступний контейнеру. Виберіть окреме
   ім’я контейнера для тесту. Запустіть `tailscale funnel --bg http://127.0.0.1:18082`.
4. Перевірте публічні `/.well-known/oauth-authorization-server` і
   `/.well-known/oauth-protected-resource`. Запит `initialize` без токена має
   повернути `401` і `WWW-Authenticate`. Після входу перевірте `initialize`,
   `notifications/initialized`, `tools/list` і один `tools/call`. Збережіть
   `Mcp-Session-Id` між викликами, якщо сервер його повертає. У Gemini Web можна
   явно обрати підключений застосунок через `@`.

[Gemini Connected Apps](https://support.google.com/gemini/answer/17209137) · [OAuth 2.1 для Gemini](https://developers.google.com/connected-apps/mcp/oauth) · [a2mcp](https://github.com/adam-ikari/a2mcp) · [mcp-oauth-gateway 0.5.0](https://github.com/xnyzer/mcp-oauth-gateway/releases/tag/v0.5.0) · [Tailscale Funnel](https://tailscale.com/docs/reference/tailscale-cli/funnel)
