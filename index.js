/**
 * ============================================================
 *  AFK-бот для Minecraft: Java Edition + Bedrock Edition
 *  Стек: Node.js (>=18), mineflayer (Java), bedrock-protocol (Bedrock)
 *
 *  Возможности:
 *   - две платформы: config.platform = "java" | "bedrock" | "auto";
 *   - подключение по IP:порту (версия определяется автоматически);
 *   - Java: опциональная авторизация AuthMe (/login, /register);
 *   - Bedrock: кастомный скин из файла skin.png (скин задаётся клиентом);
 *   - анти-AFK: чередование прыжка, поворота камеры и шагов вперёд-назад;
 *   - автоматическое переподключение при вылете (по умолчанию через 10 сек);
 *   - подробное логирование событий в консоль;
 *   - встроенный HTTP health-сервер (нужен для Render/Koyeb).
 *
 *  Настройки: config.json. Приоритет — у переменных окружения MC_* (см. .env.example).
 * ============================================================
 */

const mineflayer = require('mineflayer')
const bedrock = require('bedrock-protocol')
const bedrockOptions = require('bedrock-protocol/src/options')
const http = require('http')
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const crypto = require('crypto')

/* ============================================================
 *  Логирование
 * ============================================================ */

const COLORS = {
  reset: '\x1b[0m',
  gray: '\x1b[90m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m'
}

const TAG_COLORS = {
  CONFIG: COLORS.gray,
  CONNECT: COLORS.cyan,
  LOGIN: COLORS.green,
  SPAWN: COLORS.green,
  'ANTI-AFK': COLORS.cyan,
  AUTHME: COLORS.yellow,
  KICK: COLORS.yellow,
  RECONNECT: COLORS.yellow,
  ERROR: COLORS.red,
  STOP: COLORS.yellow,
  CHAT: COLORS.gray,
  HTTP: COLORS.gray,
  SKIN: COLORS.cyan,
  BEDROCK: COLORS.cyan
}

function log(tag, message) {
  const time = new Date().toLocaleTimeString('ru-RU', { hour12: false })
  const color = TAG_COLORS[tag] || ''
  console.log(`${COLORS.gray}[${time}]${COLORS.reset} ${color}[${tag}]${COLORS.reset} ${message}`)
}

/** Убирает ANSI-коды цветов из строк, которые присылает сервер. */
function stripAnsi(str) {
  return String(str).replace(/\x1b\[[0-9;]*m/g, '')
}

/** Причины kick/end приходят строкой или JSON-компонентом чата — приводим к читаемому виду. */
function prettyReason(reason) {
  if (!reason) return 'причина не указана'
  const text = stripAnsi(reason)
  try {
    const parsed = JSON.parse(text)
    if (typeof parsed.text === 'string' && parsed.text.trim()) return parsed.text
    if (typeof parsed.translate === 'string') return parsed.translate
    if (Array.isArray(parsed.extra)) {
      const joined = parsed.extra.map((p) => p.text || '').join('')
      if (joined.trim()) return joined
    }
  } catch (_) {
    /* это была обычная строка — ничего делать не нужно */
  }
  return text
}

/* ============================================================
 *  Конфигурация: config.json + переменные окружения (приоритет)
 * ============================================================ */

function readFileConfig() {
  const file = path.join(__dirname, 'config.json')
  if (!fs.existsSync(file)) {
    log('CONFIG', 'config.json не найден — использую переменные окружения и значения по умолчанию')
    return {}
  }
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    console.error(`Ошибка чтения config.json: ${err.message}`)
    process.exit(1)
  }
}

const raw = readFileConfig()
const env = process.env

const config = {
  // "java" | "bedrock" | "auto"
  platform: (env.MC_PLATFORM || raw.platform || 'auto').toLowerCase(),
  host: env.MC_HOST || raw.host || '',
  port: Number(env.MC_PORT || raw.port || 25565),
  username: env.MC_USERNAME || raw.username || '',
  password: env.MC_PASSWORD || raw.password || '',
  auth: (env.MC_AUTH || raw.auth || 'offline').toLowerCase(),
  version: env.MC_VERSION || raw.version || '',
  reconnectDelaySeconds: Math.max(1, Number(env.MC_RECONNECT_DELAY || raw.reconnectDelaySeconds || 10)),
  logChat: env.MC_LOG_CHAT ? env.MC_LOG_CHAT === 'true' : Boolean(raw.logChat),
  healthPort: Number(env.PORT || raw.healthPort || 3000),
  skin: {
    enabled: env.MC_SKIN_ENABLED ? env.MC_SKIN_ENABLED === 'true' : !(raw.skin && raw.skin.enabled === false),
    file: (raw.skin && raw.skin.file) || 'skin.png'
  },
  bedrock: {
    // Пусто = определить автоматически через ping; при недоступности ping — последняя версия из библиотеки
    version: env.MC_BEDROCK_VERSION || (raw.bedrock && raw.bedrock.version) || ''
  },
  authMe: {
    enabled: env.MC_AUTHME_ENABLED ? env.MC_AUTHME_ENABLED === 'true' : Boolean(raw.authMe && raw.authMe.enabled),
    loginCommand: (raw.authMe && raw.authMe.loginCommand) || '/login {password}',
    registerCommand: (raw.authMe && raw.authMe.registerCommand) || '/register {password} {password}',
    registerFirst: Boolean(raw.authMe && raw.authMe.registerFirst),
    delaySeconds: Number((raw.authMe && raw.authMe.delaySeconds) || 4),
    triggers: (raw.authMe && raw.authMe.triggers) || ['login', 'register', 'войдите', 'зарегистрир']
  },
  antiAfk: {
    minIntervalSeconds: Number(env.MC_ANTI_AFK_MIN || (raw.antiAfk && raw.antiAfk.minIntervalSeconds) || 30),
    maxIntervalSeconds: Number(env.MC_ANTI_AFK_MAX || (raw.antiAfk && raw.antiAfk.maxIntervalSeconds) || 60),
    actions: (raw.antiAfk && raw.antiAfk.actions && raw.antiAfk.actions.length)
      ? raw.antiAfk.actions
      : ['jump', 'look', 'walk']
  }
}

/* Валидация обязательных полей */
if (!['java', 'bedrock', 'auto'].includes(config.platform)) {
  console.error(`Ошибка: platform="${config.platform}" (допустимо: java, bedrock, auto).`)
  process.exit(1)
}
if (!config.host) {
  console.error('Ошибка: не указан адрес сервера. Заполните "host" в config.json или переменную MC_HOST.')
  process.exit(1)
}
if (!config.username) {
  console.error('Ошибка: не указан ник бота. Заполните "username" в config.json или переменную MC_USERNAME.')
  process.exit(1)
}
if (config.authMe.enabled && !config.password) {
  console.error('Ошибка: включена авторизация AuthMe (authMe.enabled = true), но не задан пароль.')
  console.error('Укажите "password" в config.json или переменную окружения MC_PASSWORD.')
  process.exit(1)
}
if (!['offline', 'microsoft', 'mojang'].includes(config.auth)) {
  console.error(`Ошибка: неизвестный режим авторизации "${config.auth}" (допустимо: offline, microsoft, mojang).`)
  process.exit(1)
}

/* ============================================================
 *  Состояние процесса (общее для обеих платформ)
 * ============================================================ */

let client = null // mineflayer bot или bedrock client — активная сессия
let healthServer = null

let reconnectTimer = null
let antiAfkTimer = null
let authMeTimer = null
let bedrockKeepaliveTimer = null
let authMeDone = false

let shuttingDown = false
let reconnectAttempts = 0
let antiAfkCounter = 0
let connectionsCount = 0
let lastDisconnect = null
let activePlatform = null // 'java' | 'bedrock' — платформа текущей сессии
const startedAt = Date.now()

/* ============================================================
 *  HTTP health-сервер (для Render / Koyeb / UptimeRobot)
 * ============================================================ */

function buildStatus() {
  const connected = Boolean(client)
  return {
    status: connected ? 'ok' : 'connecting',
    connected,
    platform: activePlatform || config.platform,
    username: config.username,
    server: `${config.host}:${config.port}`,
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    connections: connectionsCount,
    reconnectAttempts,
    antiAfkActions: antiAfkCounter,
    lastDisconnect,
    skinEnabled: config.skin.enabled,
    authMeEnabled: config.authMe.enabled
  }
}

function startHealthServer() {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.writeHead(200)
    res.end(JSON.stringify(buildStatus(), null, 2))
  })

  server.listen(config.healthPort, () => {
    log('HTTP', `Health-сервер слушает порт ${config.healthPort} (статус: GET /health)`)
  })

  server.on('error', (err) => {
    log('HTTP', `Health-сервер недоступен: ${err.message}`, COLORS.red)
  })

  return server
}

/* ============================================================
 *  Общие таймеры анти-AFK: раз в 30-60 сек запускаем одно действие
 *  (сами действия зависят от платформы — см. ниже)
 * ============================================================ */

function scheduleAntiAfk() {
  clearTimeout(antiAfkTimer)
  if (config.antiAfk.actions.length === 0) return

  const { minIntervalSeconds, maxIntervalSeconds } = config.antiAfk
  const min = Math.min(minIntervalSeconds, maxIntervalSeconds)
  const max = Math.max(minIntervalSeconds, maxIntervalSeconds)
  const delay = (min + Math.floor(Math.random() * (max - min + 1))) * 1000

  antiAfkTimer = setTimeout(runAntiAfkAction, delay)
}

function runAntiAfkAction() {
  const impl = activePlatform === 'bedrock' ? BEDROCK_ACTIONS : JAVA_ACTIONS
  const key = config.antiAfk.actions[antiAfkCounter % config.antiAfk.actions.length]
  const action = impl[key]
  if (action && client) {
    try {
      action.run()
      antiAfkCounter++
      log('ANTI-AFK', `Действие: ${action.title} (всего: ${antiAfkCounter})`)
    } catch (err) {
      log('ANTI-AFK', `Ошибка при выполнении "${key}": ${err.message}`, COLORS.red)
    }
  }
  scheduleAntiAfk()
}

function stopSessionTimers() {
  clearTimeout(antiAfkTimer)
  clearTimeout(authMeTimer)
  clearInterval(bedrockKeepaliveTimer)
  bedrockKeepaliveTimer = null
  antiAfkCounter = 0
}

/* ============================================================
 *  Java Edition (mineflayer)
 * ============================================================ */

const JAVA_ACTIONS = {
  jump: { title: 'прыжок', run: javaJump },
  look: { title: 'поворот камеры', run: javaLook },
  walk: { title: 'шаг вперёд-назад', run: javaWalk }
}

function javaSafeControl(state, value) {
  try {
    if (client && client.entity) client.setControlState(state, value)
  } catch (_) {
    /* бот уже отключился */
  }
}

function javaReleaseAllControls() {
  ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'].forEach((key) => javaSafeControl(key, false))
}

function javaJump() {
  javaSafeControl('jump', true)
  setTimeout(() => javaSafeControl('jump', false), 400)
}

function javaLook() {
  if (!client || !client.entity) return
  // Поворот головы относительно текущего направления: +/- 45..90 градусов
  const sign = Math.random() > 0.5 ? 1 : -1
  const delta = sign * (Math.PI / 4 + Math.random() * (Math.PI / 4))
  try {
    client.look(client.entity.yaw + delta, client.entity.pitch, true)
  } catch (_) {
    /* бот уже отключился */
  }
}

function javaWalk() {
  // Шаг вперёд (400 мс) -> шаг назад (400 мс), бот остаётся примерно на месте
  javaSafeControl('forward', true)
  setTimeout(() => {
    javaSafeControl('forward', false)
    javaSafeControl('back', true)
    setTimeout(() => javaSafeControl('back', false), 400)
  }, 400)
}

/* --- Авторизация через AuthMe (только Java) --- */

function scheduleAuthMe() {
  if (!config.authMe.enabled) return
  authMeDone = false
  clearTimeout(authMeTimer)
  authMeTimer = setTimeout(sendAuthMeCommands, config.authMe.delaySeconds * 1000)
}

/** Сессия готова принимать чат/команды? (Java: есть entity, Bedrock: спавн выполнен) */
function sessionReady() {
  if (!client) return false
  return activePlatform === 'java' ? Boolean(client.entity) : Boolean(bState && bState.spawned)
}

/** Отправка чата/команды на текущей платформе. */
function sendChatMessage(text) {
  if (activePlatform === 'java') {
    client.chat(text)
    return
  }
  if (!client) return
  try {
    if (text.startsWith('/')) {
      // Команды на Bedrock отправляются пакетом command_request
      client.write('command_request', {
        command: text,
        origin: {
          type: 'player',
          uuid: crypto.randomUUID(),
          request_id: crypto.randomUUID(),
          player_entity_id: BigInt(bState ? bState.entityId : 0)
        },
        internal: false,
        version: ''
      })
    } else {
      // Обычный чат — пакет text
      client.write('text', {
        needs_translation: false,
        category: 'authored',
        type: 'chat',
        source_name: config.username,
        message: text,
        xuid: '',
        platform_chat_id: '',
        has_filtered_message: false,
        filtered_message: ''
      })
    }
  } catch (err) {
    log('AUTHME', `Не удалось отправить пакет: ${err.message}`, COLORS.red)
  }
}

function sendAuthMeCommands() {
  if (authMeDone || !sessionReady()) return
  authMeDone = true

  const commands = config.authMe.registerFirst
    ? [config.authMe.registerCommand, config.authMe.loginCommand]
    : [config.authMe.loginCommand]

  commands.forEach((template, index) => {
    setTimeout(() => {
      if (!sessionReady()) return
      const command = template.replaceAll('{password}', config.password)
      // Пароль в лог не пишем — маскируем команду
      const masked = template.replaceAll('{password}', '***')
      log('AUTHME', `Отправка: ${masked}`)
      try {
        sendChatMessage(command)
      } catch (err) {
        log('AUTHME', `Не удалось отправить команду: ${err.message}`, COLORS.red)
      }
    }, index * 1500)
  })
}

function maybeAuthMeTrigger(messageText) {
  if (!config.authMe.enabled || authMeDone) return
  const lower = stripAnsi(messageText).toLowerCase()
  const triggered = config.authMe.triggers.some((word) => lower.includes(String(word).toLowerCase()))
  if (triggered) {
    log('AUTHME', 'Сервер запросил авторизацию — отправляю команду')
    clearTimeout(authMeTimer)
    sendAuthMeCommands()
  }
}

function connectJava() {
  log('CONNECT', `[JAVA] Подключаюсь к ${config.host}:${config.port} под ником "${config.username}"...`)

  const options = {
    host: config.host,
    port: config.port,
    username: config.username,
    auth: config.auth,
    // false => версия сервера определяется автоматически через server ping
    version: config.version || false,
    // Ошибки мы логируем сами — отключаем сырой вывод mineflayer
    hideErrors: true
  }
  // Пароль передаётся библиотеке только для онлайн-авторизации.
  // Для offline-серверов пароль используется только нашим модулем AuthMe.
  if (config.auth !== 'offline' && config.password) {
    options.password = config.password
  }

  const bot = mineflayer.createBot(options)
  client = bot
  activePlatform = 'java'
  connectionsCount++

  bot.on('login', () => {
    log('LOGIN', `[JAVA] Вошёл на сервер как "${bot.username}"`)
  })

  bot.on('spawn', () => {
    const pos = bot.entity.position
    log('SPAWN', `[JAVA] Заспавнился. Координаты: X=${pos.x.toFixed(1)} Y=${pos.y.toFixed(1)} Z=${pos.z.toFixed(1)}`)
    reconnectAttempts = 0
    scheduleAuthMe()
    scheduleAntiAfk()
  })

  bot.on('messagestr', (message) => {
    if (config.logChat) log('CHAT', stripAnsi(message))
    maybeAuthMeTrigger(message)
  })

  bot.on('kicked', (reason) => {
    log('KICK', `[JAVA] Кикнут с сервера: ${prettyReason(reason)}`, COLORS.yellow)
  })

  bot.on('error', (err) => {
    const msg = stripAnsi(err.message)
    log('ERROR', msg, COLORS.red)
    // Сервер новее, чем поддерживают библиотеки (например, Paper 26.3) — объясняем, что делать
    if (/No data available for version|This server is version/i.test(msg)) {
      log('ERROR', 'Похоже, сервер на очень свежей версии Minecraft, которую библиотека mineflayer ещё не поддерживает.', COLORS.red)
      log('ERROR', 'Варианты: подождать обновления библиотек (npm install заново), включить на сервере ViaBackwards/изменить версию сервера или подключаться через Geyser (platform: "bedrock").', COLORS.red)
    }
  })

  bot.on('end', (reason) => {
    const reasonText = prettyReason(reason)
    log('CONNECT', `[JAVA] Отключён от сервера: ${reasonText}`, COLORS.yellow)
    javaReleaseAllControls()
    stopSessionTimers()
    lastDisconnect = { platform: 'java', reason: reasonText, at: new Date().toISOString() }
    client = null
    scheduleReconnect()
  })
}

/* ============================================================
 *  Bedrock Edition (bedrock-protocol)
 * ============================================================ */

/* --- Кастомный скин: PNG -> raw RGBA -> поля Login-пакета --- */

/** Минимальный декодер PNG (8 бит, без interlace) в сырые RGBA-байты. */
function decodePngRgba(filePath) {
  const buf = fs.readFileSync(filePath)
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  if (buf.length < 8 || !buf.subarray(0, 8).equals(signature)) {
    throw new Error('файл не является PNG')
  }

  let pos = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  let palette = null
  let trns = null
  const idat = []

  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('ascii', pos + 4, pos + 8)
    const data = buf.subarray(pos + 8, pos + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'PLTE') {
      palette = data
    } else if (type === 'tRNS') {
      trns = data
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
    pos += 12 + len
  }

  if (!width || !height) throw new Error('в файле нет IHDR')
  if (bitDepth !== 8) throw new Error(`глубина цвета ${bitDepth} бит не поддерживается (нужно 8 бит)`)
  if (interlace !== 0) throw new Error('interlaced PNG не поддерживается')

  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType]
  if (!channels) throw new Error(`тип цвета PNG ${colorType} не поддерживается`)

  const raw = zlib.inflateSync(Buffer.concat(idat))
  const stride = width * channels
  if (raw.length < height * (stride + 1)) throw new Error('данные изображения неполные')

  // Расфильтровка строк PNG (фильтры 0-4)
  const img = Buffer.alloc(height * stride)
  let rp = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++]
    const rowStart = y * stride
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? img[rowStart + x - channels] : 0
      const up = y > 0 ? img[(y - 1) * stride + x] : 0
      const upLeft = y > 0 && x >= channels ? img[(y - 1) * stride + x - channels] : 0
      let v = raw[rp + x]
      switch (filter) {
        case 0: break
        case 1: v = (v + left) & 0xff; break
        case 2: v = (v + up) & 0xff; break
        case 3: v = (v + ((left + up) >> 1)) & 0xff; break
        case 4: {
          const p = left + up - upLeft
          const pa = Math.abs(p - left)
          const pb = Math.abs(p - up)
          const pc = Math.abs(p - upLeft)
          const pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft
          v = (v + pred) & 0xff
          break
        }
        default: throw new Error(`неизвестный PNG-фильтр: ${filter}`)
      }
      img[rowStart + x] = v
    }
    rp += stride
  }

  // Приводим к RGBA
  const rgba = Buffer.alloc(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    const o = i * 4
    switch (colorType) {
      case 6:
        rgba[o] = img[i * 4]; rgba[o + 1] = img[i * 4 + 1]
        rgba[o + 2] = img[i * 4 + 2]; rgba[o + 3] = img[i * 4 + 3]
        break
      case 2:
        rgba[o] = img[i * 3]; rgba[o + 1] = img[i * 3 + 1]
        rgba[o + 2] = img[i * 3 + 2]; rgba[o + 3] = 255
        break
      case 3: {
        const idx = img[i]
        rgba[o] = palette ? palette[idx * 3] : 0
        rgba[o + 1] = palette ? palette[idx * 3 + 1] : 0
        rgba[o + 2] = palette ? palette[idx * 3 + 2] : 0
        rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255
        break
      }
      case 0:
        rgba[o] = rgba[o + 1] = rgba[o + 2] = img[i]; rgba[o + 3] = 255
        break
      case 4:
        rgba[o] = rgba[o + 1] = rgba[o + 2] = img[i * 2]; rgba[o + 3] = img[i * 2 + 1]
        break
    }
  }
  return { width, height, rgba }
}

/**
 * Геометрия классического скина (ванильная модель игрока, широкие руки).
 * Все кости и UV-развёртка — стандартные для скинов 64x64 (и 128x128/256x256),
 * включая слои-овердлеи (кепка, рукава, штаны, куртка) и плащ.
 * texture_width/texture_height должны совпадать с размером текстуры скина.
 */
function buildSkinGeometry(width, height) {
  return JSON.stringify({
    format_version: '1.14.0',
    'minecraft:geometry': [
      {
        description: {
          identifier: 'geometry.humanoid.custom',
          texture_width: width,
          texture_height: height,
          visible_bounds_width: 1,
          visible_bounds_height: 2,
          visible_bounds_offset: [0, 1, 0]
        },
        bones: [
          { name: 'root', pivot: [0, 0, 0] },
          { name: 'waist', parent: 'root', pivot: [0, 12, 0] },
          { name: 'body', parent: 'waist', pivot: [0, 24, 0], cubes: [{ origin: [-4, 12, -2], size: [8, 12, 4], uv: [16, 16] }] },
          { name: 'head', parent: 'body', pivot: [0, 24, 0], cubes: [{ origin: [-4, 24, -4], size: [8, 8, 8], uv: [0, 0] }] },
          { name: 'hat', parent: 'head', pivot: [0, 24, 0], cubes: [{ origin: [-4, 24, -4], size: [8, 8, 8], uv: [32, 0], inflate: 0.5 }] },
          { name: 'rightArm', parent: 'body', pivot: [-5, 22, 0], cubes: [{ origin: [-8, 12, -2], size: [4, 12, 4], uv: [40, 16] }] },
          { name: 'rightSleeve', parent: 'rightArm', pivot: [-5, 22, 0], cubes: [{ origin: [-8, 12, -2], size: [4, 12, 4], uv: [40, 32], inflate: 0.25 }] },
          { name: 'rightItem', pivot: [-6, 15, 1], parent: 'rightArm', locators: { lead_hold: [-6, 15, 1] } },
          { name: 'leftArm', parent: 'body', pivot: [5, 22, 0], cubes: [{ origin: [4, 12, -2], size: [4, 12, 4], uv: [32, 48] }] },
          { name: 'leftSleeve', parent: 'leftArm', pivot: [5, 22, 0], cubes: [{ origin: [4, 12, -2], size: [4, 12, 4], uv: [48, 48], inflate: 0.25 }] },
          { name: 'leftItem', pivot: [6, 15, 1], parent: 'leftArm' },
          { name: 'leftLeg', parent: 'root', pivot: [1.9, 12, 0], cubes: [{ origin: [-0.1, 0, -2], size: [4, 12, 4], uv: [16, 48] }] },
          { name: 'leftPants', parent: 'leftLeg', pivot: [1.9, 12, 0], cubes: [{ origin: [-0.1, 0, -2], size: [4, 12, 4], uv: [0, 48], inflate: 0.25 }] },
          { name: 'rightLeg', parent: 'root', pivot: [-1.9, 12, 0], cubes: [{ origin: [-3.9, 0, -2], size: [4, 12, 4], uv: [0, 16] }] },
          { name: 'rightPants', parent: 'rightLeg', pivot: [-1.9, 12, 0], cubes: [{ origin: [-3.9, 0, -2], size: [4, 12, 4], uv: [0, 32], inflate: 0.25 }] },
          { name: 'jacket', parent: 'body', pivot: [0, 24, 0], cubes: [{ origin: [-4, 12, -2], size: [8, 12, 4], uv: [16, 32], inflate: 0.25 }] },
          { name: 'cape', pivot: [0, 24, 3], parent: 'body' }
        ]
      }
    ]
  })
}

/** Resource patch: указываем, какую геометрию использовать для этого скина. */
const SKIN_RESOURCE_PATCH = JSON.stringify({ geometry: { default: 'geometry.humanoid.custom' } })

function buildBedrockSkinPayload() {
  const skinFile = path.join(__dirname, config.skin.file)
  if (!fs.existsSync(skinFile)) {
    log('SKIN', `Файл скина "${config.skin.file}" не найден — бот будет со стандартным скином`, COLORS.yellow)
    return null
  }
  try {
    const skin = decodePngRgba(skinFile)
    if (skin.width !== skin.height || skin.width < 64 || skin.width > 256) {
      throw new Error(`размер ${skin.width}x${skin.height} не подходит (нужен квадрат 64x64, 128x128 или 256x256)`)
    }
    const payload = {
      SkinId: crypto.randomUUID(),
      SkinData: skin.rgba.toString('base64'),
      SkinImageWidth: skin.width,
      SkinImageHeight: skin.height,
      SkinResourcePatch: Buffer.from(SKIN_RESOURCE_PATCH).toString('base64'),
      SkinGeometryData: Buffer.from(buildSkinGeometry(skin.width, skin.height)).toString('base64'),
      // Ванильный клиент шлёт версию движка геометрии в base64 ("1.14.0" -> "MS4xNC4w")
      SkinGeometryDataEngineVersion: Buffer.from('1.14.0').toString('base64'),
      SkinGeometryName: 'geometry.humanoid.custom',
      ArmSize: 'wide',
      SkinAnimationData: '',
      AnimatedImageData: [],
      PersonaSkin: false,
      PersonaPieces: [],
      PieceTintColors: [],
      SkinColor: '#000000',
      CapeData: '',
      CapeId: '',
      CapeImageWidth: 0,
      CapeImageHeight: 0,
      CapeOnClassicSkin: false,
      PremiumSkin: false
    }
    log('SKIN', `Скин "${config.skin.file}" загружен: ${skin.width}x${skin.height}, ${skin.rgba.length} байт RGBA`)
    return payload
  } catch (err) {
    log('SKIN', `Скин не загружен (${err.message}) — бот будет со стандартным скином`, COLORS.yellow)
    return null
  }
}

/* --- Состояние Bedrock-сессии --- */

let bState = null
let bedrockKickReason = null

function resetBedrockState() {
  bState = {
    entityId: 0,
    position: { x: 0, y: 0, z: 0 },
    yaw: 0,
    pitch: 0,
    tick: 0,
    spawned: false,
    spawnTime: 0,
    authority: 'server',
    // с 1.26.60 input_data передаётся массивом имён, ранее — объектом-флагами
    arrayInput: false
  }
}

/** Флаги ввода в формате, который ожидает сериализатор текущей версии протокола. */
function bedrockFlags(names) {
  return bState && bState.arrayInput ? names : Object.fromEntries(names.map((n) => [n, true]))
}

/**
 * Отправка пакета player_auth_input — "сердцебиение" реального клиента.
 * Без него сервер (в т.ч. Geyser) считает клиента зависшим и кикает по таймауту.
 * vec2f-поля в Bedrock-протоколе — это { x, z }, а не { x, y }.
 */
function sendBedrockAuthInput(extraFlags = null) {
  if (!client || !bState || !bState.spawned) return
  bState.tick = Math.round((Date.now() - bState.spawnTime) / 50) // тики: 20 в секунду
  try {
    client.write('player_auth_input', {
      pitch: bState.pitch,
      yaw: bState.yaw,
      head_yaw: bState.yaw,
      position: bState.position,
      move_vector: { x: 0, z: 0 },
      input_data: extraFlags || bedrockFlags([]),
      input_mode: 'mouse',
      play_mode: 'normal',
      interaction_model: 'crosshair',
      interact_rotation: { x: 0, z: 0 },
      tick: bState.tick,
      delta: { x: 0, y: 0, z: 0 },
      analogue_move_vector: { x: 0, z: 0 },
      camera_orientation: { x: bState.pitch, y: bState.yaw, z: bState.yaw },
      raw_move_vector: { x: 0, z: 0 }
    })
  } catch (_) {
    /* соединение уже закрывается */
  }
}

const BEDROCK_KEEPALIVE_MS = 500

function startBedrockKeepalive() {
  clearInterval(bedrockKeepaliveTimer)
  bedrockKeepaliveTimer = setInterval(() => {
    if (bState && bState.authority === 'client') {
      // Клиент-auth режим: сервер ожидает move_player вместо player_auth_input
      sendBedrockMoveRotation()
    } else {
      sendBedrockAuthInput()
    }
  }, BEDROCK_KEEPALIVE_MS)
}

/** Серия пакетов с интервалом (для плавных действий: подскок, шаги). */
function bedrockBurst(steps, intervalMs) {
  steps.forEach((fn, i) => setTimeout(() => { if (bState) fn() }, i * intervalMs))
}

/** Сдвиг по горизонтали в направлении текущего взгляда. */
function bedrockShiftPosition(distance) {
  const rad = (bState.yaw * Math.PI) / 180
  bState.position.x += -Math.sin(rad) * distance
  bState.position.z += Math.cos(rad) * distance
}

function sendBedrockMoveRotation() {
  if (!client || !bState || !bState.spawned) return
  try {
    client.write('move_player', {
      runtime_id: bState.entityId,
      position: bState.position,
      pitch: bState.pitch,
      yaw: bState.yaw,
      head_yaw: bState.yaw,
      mode: 'normal',
      on_ground: true,
      ridden_runtime_id: 0,
      tick: bState.tick
    })
  } catch (_) {
    /* соединение уже закрывается */
  }
}

const BEDROCK_ACTIONS = {
  jump: {
    title: 'прыжок',
    run: () => {
      if (!bState) return
      const baseY = bState.position.y
      const steps = 8
      // Подскок ~1.25 блока: сервер видит реальную траекторию прыжка
      bedrockBurst(
        Array.from({ length: steps }, (_, i) => () => {
          if (!bState) return
          bState.position.y = baseY + Math.sin((Math.PI * (i + 1)) / steps) * 1.25
          sendBedrockAuthInput(bedrockFlags(['start_jumping', 'jumping']))
        }),
        50
      )
      setTimeout(() => {
        if (!bState) return
        bState.position.y = baseY
        sendBedrockAuthInput()
      }, steps * 50 + 80)
    }
  },
  look: {
    title: 'поворот камеры',
    run: () => {
      if (!bState) return
      const sign = Math.random() > 0.5 ? 1 : -1
      bState.yaw += sign * (45 + Math.floor(Math.random() * 45)) // градусы
      sendBedrockAuthInput()
    }
  },
  walk: {
    title: 'шаг вперёд-назад',
    run: () => {
      if (!bState) return
      const startPos = { ...bState.position }
      const step = 0.3
      const steps = [1, 2, 3, 4, 3, 2, 1, 0] // вперёд на 1.2 блока и обратно
      bedrockBurst(
        steps.map((n) => () => {
          if (!bState) return
          bedrockShiftPosition(step)
          if (n === 0) bState.position = { ...startPos }
          sendBedrockAuthInput()
        }),
        120
      )
    }
  }
}

/** Проверка доступности Bedrock-сервера + определение версии протокола. */
async function detectBedrockVersion() {
  if (config.bedrock.version) {
    log('CONFIG', `[BEDROCK] Версия протокола задана вручную: ${config.bedrock.version}`)
    return { version: config.bedrock.version, detected: false }
  }
  try {
    const ad = await pingBedrockServer()
    const version = Object.keys(bedrockOptions.Versions).find((v) => bedrockOptions.Versions[v] === Number(ad.protocol))
    log('CONNECT', `[BEDROCK] Сервер ответил на ping: MOTD "${String(ad.motd || '').slice(0, 40)}", версия ${ad.version} (протокол ${ad.protocol})`)
    if (!version) throw new Error(`протокол ${ad.protocol} не поддерживается библиотекой`)
    return { version, detected: true }
  } catch (err) {
    log('CONNECT', `[BEDROCK] Ping не ответил (${err.message}).`, COLORS.yellow)
    log('CONNECT', '[BEDROCK] Попробую подключиться с последней версией протокола.', COLORS.yellow)
    log('CONNECT', '[BEDROCK] Если сервер кикнет с "Outdated client" — укажите его версию в config.json (bedrock.version).', COLORS.yellow)
    return { version: bedrockOptions.CURRENT_VERSION, detected: false }
  }
}

/**
 * Ping Bedrock-сервера. Сначала используется нативный RakNet (быстрее),
 * при его недоступности (часть контейнеров/хостингов не запускает native-модули)
 * — чисто-JS реализация из bedrock-protocol.
 */
async function pingBedrockServer() {
  try {
    return await bedrock.ping({ host: config.host, port: config.port, timeout: 4000 })
  } catch (_) {
    /* нативный модуль недоступен — пробуем JS-бэкенд */
  }
  const initRaknet = require('bedrock-protocol/src/rak')
  const { RakClient } = initRaknet('jsp-raknet')
  const client = new RakClient({ host: config.host, port: config.port, useWorkers: false })
  try {
    const text = await client.ping(4000)
    const { fromServerName } = require('bedrock-protocol/src/server/advertisement')
    return fromServerName(text)
  } finally {
    try { client.close() } catch (_) { /* уже закрыт */ }
  }
}

async function connectBedrock() {
  const skinPayload = config.skin.enabled ? buildBedrockSkinPayload() : null

  let versionInfo
  try {
    versionInfo = await detectBedrockVersion()
  } catch (err) {
    log('ERROR', `[BEDROCK] ${err.message}`, COLORS.red)
    lastDisconnect = { platform: 'bedrock', reason: err.message, at: new Date().toISOString() }
    scheduleReconnect()
    return
  }

  log('CONNECT', `[BEDROCK] Подключаюсь к ${config.host}:${config.port} под ником "${config.username}" (протокол ${versionInfo.version})...`)

  resetBedrockState()

  const useMicrosoftAuth = config.auth !== 'offline' // bedrock: offline | microsoft
  const clientOptions = {
    host: config.host,
    port: config.port,
    username: config.username,
    version: versionInfo.version,
    // offline = без Xbox Live (пиратские/офлайн-серверы и Geyser без онлайн-авторизации);
    // microsoft = вход через настоящий аккаунт (когда сервер требует Xbox Live)
    offline: !useMicrosoftAuth,
    skipPing: true, // версию уже определили — не пингуем повторно
    skinData: skinPayload || undefined,
    conLog: (msg) => log('BEDROCK', stripAnsi(msg)),
    autoInitPlayer: true,
    // Чисто-JS реализация RakNet: работает в любой среде (native-модуль
    // требует компиляции и может не забиндиться в контейнерах)
    raknetBackend: 'jsp-raknet',
    useRaknetWorkers: false
  }
  if (useMicrosoftAuth) {
    clientOptions.profilesFolder = path.join(__dirname, '.profiles')
    clientOptions.onMsaCode = (code) => {
      log('LOGIN', 'Требуется вход в Microsoft-аккаунт. Откройте ссылку и введите код:')
      log('LOGIN', `  ${code.verification_uri}`)
      log('LOGIN', `  Код: ${code.user_code}`)
    }
  }

  const bc = bedrock.createClient(clientOptions)
  client = bc
  activePlatform = 'bedrock'
  connectionsCount++

  bc.on('loggingIn', () => {
    log('CONNECT', '[BEDROCK] RakNet-соединение установлено, отправляю логин...')
  })

  bc.on('spawn', () => {
    bState.spawned = true
    bState.spawnTime = Date.now()
    // С 1.26.60 input_data сериализуется массивом имён флагов
    if (typeof bc.versionGreaterThanOrEqualTo === 'function') {
      bState.arrayInput = bc.versionGreaterThanOrEqualTo('1.26.60')
    }
    const pos = bState.position
    log('SPAWN', `[BEDROCK] Заспавнился. Координаты: X=${pos.x.toFixed(1)} Y=${pos.y.toFixed(1)} Z=${pos.z.toFixed(1)}`)
    reconnectAttempts = 0
    startBedrockKeepalive()
    scheduleAuthMe()
    scheduleAntiAfk()
  })

  bc.on('start_game', (packet) => {
    bState.entityId = Number(packet.runtime_entity_id ?? packet.entity_id ?? 0)
    if (packet.player_position) bState.position = { ...packet.player_position }
    log('LOGIN', '[BEDROCK] Сервер принял логин, получаю данные мира...')
  })

  bc.on('set_movement_authority', (packet) => {
    bState.authority = packet.movement_authority
    log('BEDROCK', `Режим движения сервера: ${packet.movement_authority}`)
  })

  bc.on('move_player', (packet) => {
    // Сервер прислал коррекцию позиции — если это про нас, запоминаем
    if (bState && bState.entityId && Number(packet.runtime_id) === bState.entityId) {
      if (packet.position) bState.position = { ...packet.position }
      bState.yaw = packet.yaw
      bState.pitch = packet.pitch
    }
  })

  bc.on('text', (packet) => {
    const text = stripAnsi(String(packet.message || ''))
    if (config.logChat) {
      const who = packet.source_name ? `${packet.source_name}: ` : ''
      log('CHAT', who + text)
    }
    // Триггеры AuthMe работают и на Bedrock (через Geyser команды доходят до сервера)
    maybeAuthMeTrigger(text)
  })

  bc.on('kick', (packet) => {
    bedrockKickReason = prettyReason(packet.message)
    log('KICK', `[BEDROCK] Кикнут с сервера: ${bedrockKickReason}`, COLORS.yellow)
  })

  bc.on('error', (err) => {
    log('ERROR', `[BEDROCK] ${stripAnsi(err.message)}`, COLORS.red)
  })

  bc.on('close', () => {
    log('CONNECT', '[BEDROCK] Отключён от сервера', COLORS.yellow)
    stopSessionTimers()
    lastDisconnect = { platform: 'bedrock', reason: bedrockKickReason || 'соединение закрыто', at: new Date().toISOString() }
    bedrockKickReason = null
    client = null
    bState = null
    scheduleReconnect()
  })
}

/* ============================================================
 *  Запуск платформы и авто-переподключение
 * ============================================================ */

async function detectPlatform() {
  // platform = "auto": сначала ping Bedrock (UDP), если ответа нет — считаем сервером Java
  try {
    const ad = await bedrock.ping({ host: config.host, port: config.port, timeout: 4000 })
    log('CONFIG', `Автоопределение: сервер Bedrock (протокол ${ad.protocol})`)
    return 'bedrock'
  } catch (_) {
    log('CONFIG', 'Автоопределение: Bedrock не ответил — подключаюсь как к Java-серверу')
    return 'java'
  }
}

function startPlatform() {
  const platform = config.platform === 'auto' ? detectPlatform() : Promise.resolve(config.platform)
  platform.then((p) => {
    if (p === 'bedrock') connectBedrock()
    else connectJava()
  }).catch((err) => {
    log('ERROR', stripAnsi(err.message), COLORS.red)
    scheduleReconnect()
  })
}

function scheduleReconnect() {
  if (shuttingDown) return
  clearTimeout(reconnectTimer)

  reconnectAttempts++
  log('RECONNECT', `Повторное подключение через ${config.reconnectDelaySeconds} сек (попытка №${reconnectAttempts})`, COLORS.yellow)

  reconnectTimer = setTimeout(() => {
    startPlatform()
  }, config.reconnectDelaySeconds * 1000)
}

/* ============================================================
 *  Корректная остановка (Ctrl+C / SIGTERM от хостинга)
 * ============================================================ */

function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true

  log('STOP', `Получен сигнал ${signal} — останавливаю бота...`, COLORS.yellow)
  clearTimeout(reconnectTimer)
  stopSessionTimers()

  try {
    if (client && activePlatform === 'java') client.quit()
    else if (client && activePlatform === 'bedrock' && client.disconnect) client.disconnect('Бот остановлен')
    else if (client && client.close) client.close()
  } catch (_) {
    /* сессия уже закрыта */
  }

  if (healthServer) {
    healthServer.close(() => process.exit(0))
  }
  // Страховка: выходим не позже чем через 2 секунды
  setTimeout(() => process.exit(0), 2000).unref()
}

process.on('SIGINT', () => shutdown('SIGINT (Ctrl+C)'))
process.on('SIGTERM', () => shutdown('SIGTERM'))

// Не даём разовым ошибкам Node.js уронить бота на 24/7-хостинге
process.on('uncaughtException', (err) => {
  log('ERROR', `Необработанное исключение: ${stripAnsi(err.message)}`, COLORS.red)
})
process.on('unhandledRejection', (err) => {
  log('ERROR', `Необработанный rejection: ${stripAnsi(String(err && err.message ? err.message : err))}`, COLORS.red)
})

/* ============================================================
 *  Запуск
 * ============================================================ */

console.log('============================================================')
console.log('  Minecraft AFK-бот (Java + Bedrock, mineflayer/bedrock-protocol)')
console.log('============================================================')
log('CONFIG', `Платформа: ${config.platform === 'auto' ? 'автоопределение' : config.platform.toUpperCase()}`)
log('CONFIG', `Сервер: ${config.host}:${config.port}`)
log('CONFIG', `Ник: ${config.username} | Режим авторизации: ${config.auth}`)
if (config.platform !== 'bedrock') log('CONFIG', `Версия Java-протокола: ${config.version || 'автоопределение через ping'}`)
if (config.platform !== 'java') log('CONFIG', `Версия Bedrock-протокола: ${config.bedrock.version || 'автоопределение через ping'}`)
if (config.platform !== 'java') log('CONFIG', 'Bedrock-режим совместим с серверами Java+Geyser (подключение через Geyser-порт)')
log('CONFIG', `Скин: ${config.skin.enabled ? `"${config.skin.file}" (только Bedrock)` : 'выключен'}`)
log('CONFIG', `Анти-AFK: ${config.antiAfk.actions.join(' -> ')} каждые ${config.antiAfk.minIntervalSeconds}-${config.antiAfk.maxIntervalSeconds} сек`)
log('CONFIG', `Авто-переподключение: через ${config.reconnectDelaySeconds} сек после вылета`)
log('CONFIG', `AuthMe: ${config.authMe.enabled ? `включён (команда "${config.authMe.loginCommand}")` : 'выключен'}`)
log('CONFIG', `Лог чата: ${config.logChat ? 'включён' : 'выключен'}`)
console.log('------------------------------------------------------------')

healthServer = startHealthServer()
startPlatform()
