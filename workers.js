/**
 * Cloudflare Worker — Telegram 私聊 ⇄ 超级群话题 转发机器人（优化版 v3）
 */

/* ============================== 1. KV 键空间 ============================== */

const SHAW_KV = {
  topicByUser: (userId) => `shaw:topic:user:${userId}`,
  userByThread: (threadId) => `shaw:topic:thread:${threadId}`,
  userProfile: (userId) => `shaw:user:${userId}:profile`,
  verifySession: (userId) => `shaw:verify:${userId}`,
  spamState: (userId) => `shaw:spam:${userId}`,
  rateLimit: (userId) => `shaw:rl:${userId}`,
  topicCreateLock: (userId) => `shaw:lock:topic:${userId}`,
  // 冷却索引：expireAt 补零到 13 位，字典序即时间序
  cooldownIndex: (expireAt, userId) => `shaw:cool:${String(expireAt).padStart(13, "0")}:${userId}`,
  // 一次性迁移标记：索引机制上线前就已冷却的老用户没有索引键
  coolIndexMigrated: () => "shaw:mig:coolidx",
  coolIndexCursor: () => "shaw:mig:coolidx:cursor",
  kvCleanCursor: () => "shaw:mig:kvclean:cursor",
  mediaGroupItem: (direction, sourceChatId, groupId, messageId) => `shaw:mg:${direction}:${sourceChatId}:${groupId}:${messageId}`,
  mediaGroupPrefix: (direction, sourceChatId, groupId) => `shaw:mg:${direction}:${sourceChatId}:${groupId}:`,
  aiVerdict: (hash) => `shaw:ai:${hash}`,
  aiAlert: () => "shaw:ai:alert",
  processedUpdate: (updateId) => `shaw:update:${updateId}`,
};

const SHAW_PREFIX = {
  cooldown: "shaw:cool:",
  user: "shaw:user:",
  topic: "shaw:topic:",
  verify: "shaw:verify:",
  spam: "shaw:spam:",
  rateLimit: "shaw:rl:",
  mediaGroup: "shaw:mg:",
  lock: "shaw:lock:",
  ai: "shaw:ai:",
};

// /kvstat 展示的分类。注意 "shaw:topic:" 同时覆盖 user 与 thread 两个子前缀。
const KV_STAT_GROUPS = [
  { label: "用户档案 profile", prefix: SHAW_PREFIX.user },
  { label: "冷却索引", prefix: SHAW_PREFIX.cooldown },
  { label: "话题映射（双向）", prefix: SHAW_PREFIX.topic },
  { label: "验证会话", prefix: SHAW_PREFIX.verify },
  { label: "风控状态", prefix: SHAW_PREFIX.spam },
  { label: "限频计数", prefix: SHAW_PREFIX.rateLimit },
  { label: "相册缓冲", prefix: SHAW_PREFIX.mediaGroup },
  { label: "话题创建锁", prefix: SHAW_PREFIX.lock },
  { label: "AI 判定缓存", prefix: SHAW_PREFIX.ai },
];

/* ============================== 2. 配置 ============================== */

const SHAW_SETTINGS = {
  verify: {
    ttlSec: 180,
    maxAttempts: 3,
    optionCount: 6,
    cooldownMs: 10 * 60 * 1000,
  },
  trust: {
    newUserWindowMs: 24 * 60 * 60 * 1000,
    trustedBypassAdCheck: true,
  },
  rateLimit: {
    newcomer: [
      { windowSec: 10, limit: 2 },
      { windowSec: 60, limit: 6 },
    ],
    normal: [
      { windowSec: 10, limit: 4 },
      { windowSec: 60, limit: 12 },
    ],
  },
  antiSpam: {
    rejectForwardedPrivateMessages: true,
    repeatWindowMs: 90 * 1000,
    repeatThreshold: 3,
    riskWindowMs: 10 * 60 * 1000,
    riskThresholdHitsNew: 1,
    riskThresholdHitsNormal: 3,
    hardScoreNew: 4,
    hardScoreNormal: 5,
    softScoreNew: 1,
    softScoreNormal: 3,
    cooldownMs: 2 * 60 * 60 * 1000,
  },
  ai: {
    minChars: 4,
    // 闸门：静态打分 >= gateMinScore，或文本长度 >= gateMinLen 才花钱调模型
    gateMinScore: 1,
    gateMinLen: 10,
    cacheTtlSec: 3600,
    // 推理类模型（如 @cf/zai-org/glm-4.7-flash）会先消耗 token 输出思考内容，
    // 预算太小会导致思考没结束、最终 content 为 null。必须留足预算。
    maxTokens: 1024,
    alertThrottleSec: 1800,
  },
  mediaGroupFlushDelayMs: 2000,
  mediaGroupTtlSec: 120,
  mediaGroupMaxItems: 10,
  captionMaxLen: 1024,
  profileTtlSec: 180 * 24 * 60 * 60,
  adminCacheTtlMs: 60 * 1000,
  topicLock: { ttlSec: 60, waitMs: 100, maxRounds: 3 },
};

const SHAW_COMMON_SENSE_QUESTIONS = [
  { question: "太阳通常从哪边升起？", options: ["东边", "西边", "北边", "南边"], correctIndex: 0 },
  { question: "一年有多少个月？", options: ["10", "11", "12", "13"], correctIndex: 2 },
  { question: "水在标准大气压下大约多少℃沸腾？", options: ["0℃", "50℃", "100℃", "150℃"], correctIndex: 2 },
  { question: "地球上白天和黑夜主要由什么造成？", options: ["地球自转", "月亮绕地球", "太阳绕地球", "季节变化"], correctIndex: 0 },
  { question: "中国首都城市是？", options: ["上海", "北京", "广州", "深圳"], correctIndex: 1 },
  { question: "一周通常有几天？", options: ["5", "6", "7", "8"], correctIndex: 2 },
];

const THREAD_ADMIN_COMMANDS = new Set(["close", "open", "uf", "trust", "untrust"]);
const DEFAULT_AI_MODEL = "@cf/meta/llama-3.1-8b-instruct";

/* ============================== 3. 入口 ============================== */

export default {
  async fetch(request, env, ctx) {
    const bootstrapError = validateEnv(env);
    if (bootstrapError) return new Response(bootstrapError, { status: 500 });

    if (request.method === "GET") return new Response("OK");

    if (request.method !== "POST") return new Response("OK");

    // P1-4：来源校验。任何人 POST 你的 Worker 域名都能替你烧 AI 额度，
    // 这条校验是纯成本防线。未配置 WEBHOOK_SECRET 时保持旧行为，只打日志。
    if (env.WEBHOOK_SECRET) {
      const got = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (got !== env.WEBHOOK_SECRET) {
        console.warn("webhook secret 不匹配，已丢弃");
        return new Response("OK");
      }
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("OK");
    }

    // P1-1：立即回 200，把整条链路丢进 waitUntil。
    // 原实现同步 await（含 KV、AI、getChatMember、forwardMessage），
    // 一旦超时 Telegram 会重投同一 update，且没有去重 → 重复转发 + 重复扣额度。
    ctx.waitUntil(processUpdateOnce(update, env, ctx).catch((err) => {
      console.error("processUpdate 未捕获异常:", safeErrorSummary(err));
    }));

    return new Response("OK");
  },
};

async function processUpdateOnce(update, env, ctx) {
  const updateId = Number(update?.update_id);
  if (!Number.isSafeInteger(updateId) || updateId < 0) {
    return processUpdate(update, env, ctx);
  }

  const dedupeKey = SHAW_KV.processedUpdate(updateId);
  try {
    if (await env.PM.get(dedupeKey)) return;
  } catch (err) {
    console.error("Webhook update 去重读取失败，继续处理:", safeErrorSummary(err));
    return processUpdate(update, env, ctx);
  }

  const completed = await processUpdate(update, env, ctx);
  if (completed !== false) {
    try {
      await env.PM.put(dedupeKey, "1", { expirationTtl: 24 * 60 * 60 });
    } catch (err) {
      console.error("Webhook update 去重写入失败:", safeErrorSummary(err));
    }
  }
}

async function processUpdate(update, env, ctx) {
  if (!update || typeof update !== "object") return true;

  try {
    if (update.callback_query) {
      await handleCallbackQuery(update.callback_query, env);
      return true;
    }

    const msg = update.message || update.channel_post;
    if (!msg) return true;

    if (msg.chat?.type === "private") {
      await handlePrivateChatMessage(msg, env, ctx);
      return true;
    }

    const supergroupId = Number(env.SUPERGROUP_ID);
    if (Number(msg.chat?.id) !== supergroupId) return true;

    if (!msg.message_thread_id) {
      if (msg.text?.startsWith("/")) await handleSupergroupControlCommand(msg, env);
      return true;
    }

    await handleSupergroupThreadMessage(msg, env, ctx);
    return true;
  } catch (err) {
    const errorText = safeErrorSummary(err);
    console.error("Unhandled error:", errorText);

    // BUG-2：只回固定文案。原实现把 err.message 回吐给用户，
    // 而 fetch 失败信息里可能带含 BOT_TOKEN 的完整 URL。
    const privateChatId = update?.message?.chat?.type === "private" ? update.message.chat.id : null;
    if (privateChatId) {
      await sendPrivate(env, privateChatId, "⚠️ 处理失败，请稍后重试。");
    }
    await alertAdmin(env, `⚠️ <b>机器人内部异常</b>\n<code>${escapeHtml(errorText)}</code>`);
    return false;
  }
}

function validateEnv(env) {
  const missing = [];
  if (!env.PM) missing.push("KV 'PM' 未绑定");
  if (!env.BOT_TOKEN) missing.push("BOT_TOKEN 未设置");
  if (!env.SUPERGROUP_ID) missing.push("SUPERGROUP_ID 未设置");
  return missing.length ? `Error: ${missing.join("; ")}` : "";
}

/* ============================== 4. AI 风控 ============================== */

// Worker 运行期间记录 AI 不可用状态：避免模型故障时每条消息都再打一次失败的 AI 请求。
const aiBackoffUntil = new Map();
const AI_BACKOFF_MS = 60 * 1000;

function isAiBackedOff() {
  const until = aiBackoffUntil.get("ai");
  return Boolean(until && Date.now() < until);
}

function markAiBackoff() {
  aiBackoffUntil.set("ai", Date.now() + AI_BACKOFF_MS);
}

function clearAiBackoff() {
  aiBackoffUntil.delete("ai");
}

function redactSecrets(text) {
  return String(text ?? "")
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, "Bearer [REDACTED]")
    .replace(/[?&](token|secret_token)=[^&\s]+/gi, "$1=[REDACTED]");
}

function safeErrorSummary(err) {
  const message = err?.message || err || "";
  return redactSecrets(String(message)).slice(0, 200);
}

async function checkSpamWithAI(env, text, { useCache = true } = {}) {
  if (!env.AI || !text || text.trim().length < SHAW_SETTINGS.ai.minChars) return null;
  if (isAiBackedOff()) return null;

  const modelName = env.AI_MODEL || DEFAULT_AI_MODEL;
  const truncated = text.slice(0, 300);

  // P0-4：判定结果缓存。同一段文案（黑产批量复制粘贴极其常见）
  // 一次推理之后 1 小时内全部命中缓存，成本几乎归零。
  let cacheKey;
  if (useCache) {
    try {
      const bytes = new TextEncoder().encode(JSON.stringify([modelName, truncated]));
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const fingerprint = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
      cacheKey = SHAW_KV.aiVerdict(`v3:${fingerprint}`);
      const cached = await env.PM.get(cacheKey);
      if (cached === "1" || cached === "0") return cached === "1";
    } catch (err) {
      console.error("AI 缓存读取失败:", safeErrorSummary(err));
    }
  }

  try {
    const response = await env.AI.run(modelName, {
      messages: [
        {
          role: "system",
          content:
            "你是 Telegram 反垃圾风控分类器。判断用户消息是否属于垃圾广告、黑产引流、买卖账号、诈骗。" +
            "最终只输出一个英文单词：YES 表示违规，NO 表示正常。不要解释，不要标点，不要输出思考过程。",
        },
        { role: "user", content: truncated },
      ],
      max_tokens: SHAW_SETTINGS.ai.maxTokens,
      max_completion_tokens: SHAW_SETTINGS.ai.maxTokens,
      temperature: 0,
    });

    // 只读最终正文 content；content 为 null/空说明模型没给出最终答案（例如思考被截断）。
    // 绝不能把 reasoning 思考过程当成判定结果，否则思考里出现某个词就会误判。
    const rawContent = extractFinalContent(response);
    const verdict = parseVerdict(rawContent);
    if (verdict === null) {
      const finishReason = response?.choices?.[0]?.finish_reason ?? "unknown";
      const responseText = safeJsonStringify(response);
      throw new Error(
        `AI 未给出最终 YES/NO 判定（finish_reason=${finishReason}，content=${JSON.stringify(rawContent)}），` +
          `原始响应："${redactSecrets(responseText).slice(0, 500)}"`
      );
    }
    const isSpam = verdict;
    clearAiBackoff();

    console.log(`AI[${modelName}] 判定=${isSpam ? "YES" : "NO"}`);

    if (cacheKey) {
      await env.PM
        .put(cacheKey, isSpam ? "1" : "0", { expirationTtl: SHAW_SETTINGS.ai.cacheTtlSec })
        .catch((e) => console.error("AI 缓存写入失败:", safeErrorSummary(e)));
    }

    return isSpam;
  } catch (err) {
    // AI 失败后进入短时退避，避免故障期间每条消息都重复打一次 AI。
    markAiBackoff();
    await recordAiFailure(env, modelName, err);
    return null;
  }
}

// BUG-1：原正则 /<think>…/ 中间是零宽字符，永远匹配不到真实 <think> 标签，
// Qwen 的思考链会整段进入 includes("YES")，只要思维链里出现 YES 就误杀。
function stripThinkTags(text) {
  return String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<\/?think>/gi, "");
}

function safeJsonStringify(value) {
  try {
    return JSON.stringify(value) || String(value ?? "");
  } catch {
    return String(value ?? "");
  }
}

/**
 * 只从最终答案字段取正文：choices[0].message.content 或旧式 response。
 * 明确不读取 reasoning / reasoning_content 等思考过程字段。
 */
function extractFinalContent(response) {
  const message = response?.choices?.[0]?.message;
  const contentParts = Array.isArray(message?.content)
    ? message.content.map((part) => (typeof part === "string" ? part : part?.text || "")).join("")
    : message?.content;
  for (const value of [contentParts, response?.response, response?.result?.response]) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

/**
 * 解析最终正文里的 YES/NO。只接受正文整体是 YES 或 NO（允许少量标点/空白）。
 * 不接受思考过程、不接受正文里夹带解释的情况。
 */
function parseVerdict(text) {
  const clean = stripThinkTags(String(text || "")).trim().toUpperCase();
  const match = /^(YES|NO)[.!。！]?$/.exec(clean);
  if (match) return match[1] === "YES";
  return null;
}

async function recordAiFailure(env, modelName, err) {
  const detail = `${modelName}: ${safeErrorSummary(err)}`;
  console.error("AI 调用失败:", detail);
  try {
    if (await env.PM.get(SHAW_KV.aiAlert())) return;
    await env.PM.put(SHAW_KV.aiAlert(), "1", { expirationTtl: SHAW_SETTINGS.ai.alertThrottleSec });
    await alertAdmin(
      env,
      `🚨 <b>AI 风控不可用，已切换为保守拦截</b>\n模型：<code>${escapeHtml(modelName)}</code>\n` +
        `错误：<code>${escapeHtml(detail.slice(0, 200))}</code>\n` +
        "未信任用户的新消息会暂存到专属话题待管理员确认；60 秒内不再重试 AI。"
    );
  } catch (e) {
    console.error("AI 告警发送失败:", safeErrorSummary(e));
  }
}

function aiGateApplies(msg, verdict, isTrusted) {
  if (isTrusted && SHAW_SETTINGS.trust.trustedBypassAdCheck) return false;
  if (verdict.repeatBlocked || verdict.adBlocked) return false;
  const rawText = msg.text || msg.caption || "";
  if (!rawText) return false;
  return rawText.length >= SHAW_SETTINGS.ai.gateMinLen || verdict.score >= SHAW_SETTINGS.ai.gateMinScore;
}

/**
 * AI 审核失败时的保守处理：不直接转发给群，也不直接给用户冷却，
 * 而是把消息暂存到该用户专属话题并提示管理员人工确认。
 */
async function holdForManualReview(userId, msg, env, topic, reasonDetail = "AI 风控审核不可用") {
  const notice = "⚠️ 暂存待管理员确认：AI 审核暂不可用，该消息不会自动转发。";
  let threadId = topic?.threadId || null;

  if (!threadId) {
    try {
      const ensuredTopic = await getOrCreateUserTopic(msg, userId, env);
      threadId = ensuredTopic?.threadId || null;
    } catch (err) {
      console.error("人工审核话题创建失败:", safeErrorSummary(err));
      await sendPrivate(env, userId, "⚠️ AI 审核与话题暂存暂不可用，请稍后重试。");
      return false;
    }
    if (!threadId) {
      await sendPrivate(env, userId, "⚠️ AI 审核与话题暂存暂不可用，请稍后重试。");
      return false;
    }
  }

  const payload = {
    chat_id: Number(env.SUPERGROUP_ID),
    message_thread_id: threadId,
    text:
      `⚠️ <b>待人工确认</b>（${escapeHtml(reasonDetail)}）\n` +
      `UID <code>${userId}</code> 的消息未通过自动审核，未自动转发。\n` +
      "管理员确认无误后可手动处理；发送 /uf 可解除该用户冷却。",
  };

  if (msg.media_group_id) {
    // 相册暂存到缓冲并附带提示，不直接转发。
    await shawTelegramCall(env, "sendMessage", payload);
    await collectAndFlushMediaGroup(msg, env, { waitUntil: () => {} }, {
      direction: "review",
      targetChatId: Number(env.SUPERGROUP_ID),
      threadId,
    });
  } else {
    const copied = await shawTelegramCall(env, "copyMessage", {
      chat_id: Number(env.SUPERGROUP_ID),
      from_chat_id: msg.chat.id,
      message_id: msg.message_id,
      message_thread_id: threadId,
    });
    if (!copied.ok) {
      console.error("暂存消息复制失败:", redactSecrets(String(copied?.description || "unknown")).slice(0, 160));
    }
    await shawTelegramCall(env, "sendMessage", payload);
  }

  await sendPrivate(env, userId, notice);
  return true;
}

/* ============================== 5. 私聊主流程 ============================== */

async function handlePrivateChatMessage(msg, env, ctx) {
  // BUG-4：统一身份来源
  const userId = msg.from?.id ?? msg.chat?.id;
  const text = (msg.text || "").trim();
  const parsed = parseCommand(text);
  const now = Date.now();

  // P0-5：profile 只读一次，后续全部透传
  const profile = await getUserProfile(userId, env);
  const isTrusted = profile.trusted === true;

  if (!isTrusted && profile.cooldownUntil && now < profile.cooldownUntil) {
    await sendPrivate(env, userId, "⏳ 当前账号处于冷却中，请稍后再试。");
    return;
  }

  const topic = await getUserTopicIfExists(userId, env);

  if (parsed && parsed.cmd === "start") {
    if (topic?.closed) {
      await sendPrivate(env, userId, "🚫 当前对话暂不可用，请稍后再试。");
    } else if (profile.verified) {
      await sendPrivate(env, userId, "你已通过验证，可以直接发送消息。");
    } else {
      await sendVerificationChallenge(userId, env);
    }
    return;
  }

  if (!profile.verified) {
    await ensureVerificationPrompt(userId, env);
    return;
  }

  if (parsed) return; // 已验证用户的其他 / 命令不转发

  // 关闭话题时，仍向原 thread 尝试转发以便区分“话题关闭”与“话题已删除”。
  // Telegram 对已关闭的话题会拒绝转发；只有明确的 thread/topic not found 才允许失效恢复。
  if (topic?.closed) {
    const checked = await shawTelegramCall(env, "forwardMessage", {
      chat_id: Number(env.SUPERGROUP_ID),
      from_chat_id: userId,
      message_id: msg.message_id,
      message_thread_id: topic.threadId,
    });
    if (checked.ok) {
      if (checked.result?.message_id) {
        await shawTelegramCall(env, "deleteMessage", {
          chat_id: Number(env.SUPERGROUP_ID),
          message_id: checked.result.message_id,
        });
      }
      await sendPrivate(env, userId, "🚫 当前对话暂不可用，请稍后再试。");
      return;
    }
    const detail = String(checked.description || "").toLowerCase();
    const topicMissing = checked.error_code === 400 && /(message )?(thread|topic) (id )?not found/.test(detail);
    if (!topicMissing) {
      await sendPrivate(env, userId, "🚫 当前对话暂不可用，请稍后再试。");
      return;
    }
    await invalidateUserTopic(userId, topic, env);
    await resetUserVerification(userId, env);
    await sendPrivate(env, userId, "⚠️ 当前对话暂不可用，请稍后再试。");
    return;
  }
  if (msg.contact) {
    await handleSpamOutcome(
      userId,
      msg,
      env,
      topic,
      profile,
      isTrusted,
      {
        action: isTrusted ? "drop" : "cooldown",
        score: 99,
        reasons: ["contact:hard_block"],
        detail: "私聊联系人名片触发硬拦截",
        userText: "⛔ 不接收联系人名片消息。请直接输入你要咨询的内容。",
      },
      now
    );
    return;
  }

  // --- 硬拦截 2：转发 / 特殊组件 ---
  if (SHAW_SETTINGS.antiSpam.rejectForwardedPrivateMessages && isForwardedMessage(msg)) {
    await handleSpamOutcome(
      userId,
      msg,
      env,
      topic,
      profile,
      isTrusted,
      {
        action: isTrusted ? "drop" : "cooldown",
        score: 99,
        reasons: ["forwarded:hard_block"],
        detail: "私聊转发消息触发硬拦截",
        userText: "⛔ 为防止转发推广绕过审核，机器人不接收转发消息。请直接输入你要咨询的内容。",
      },
      now
    );
    return;
  }

  // 验证通过后的 24 小时内只接受纯文字；所有媒体、贴纸、位置、投票等类型都直接拦截。
  const verifiedAt = Number(profile.verifiedAt || 0);
  const hasValidVerifiedAt = Number.isFinite(verifiedAt) && verifiedAt > 0 && verifiedAt <= now;
  const isNewUser = !isTrusted && (!hasValidVerifiedAt || now - verifiedAt < SHAW_SETTINGS.trust.newUserWindowMs);
  if (isNewUser && !isPureTextMessage(msg)) {
    await handleSpamOutcome(
      userId,
      msg,
      env,
      topic,
      profile,
      isTrusted,
      {
        action: "drop",
        score: 99,
        reasons: ["new_user_non_text:hard_block"],
        detail: "新用户仅允许发送纯文字消息",
        userText: "⛔ 新用户暂时仅接收纯文字消息，请勿发送贴纸、图片、文件或其他类型消息。",
      },
      now
    );
    return;
  }

  // --- 限频（P0-2：单 key）---
  const limiterRules = isNewUser ? SHAW_SETTINGS.rateLimit.newcomer : SHAW_SETTINGS.rateLimit.normal;

  if (!(await consumeRateLimit(userId, limiterRules, env, now))) {
    await sendPrivate(env, userId, "⚠️ 发送太频繁了，请稍后再发。");
    return;
  }

  // --- 统一风控判定（P0-1：一次读、一次写）---
  const verdict = await evaluateSpam(userId, msg, isNewUser, env, now);
  const bypassAdCheck = isTrusted && SHAW_SETTINGS.trust.trustedBypassAdCheck;

  let outcome = null;

  if (verdict.repeatBlocked) {
    outcome = {
      action: "cooldown",
      score: 0,
      reasons: verdict.repeatReasons,
      detail: "重复骚扰内容触发自动冷却",
      userText: "🚫 检测到重复骚扰内容，账号已临时冷却。",
    };
  } else if (!bypassAdCheck) {
    if (verdict.adBlocked) {
      // 静态规则已达标，不再花 AI 的钱
      outcome = {
        action: "cooldown",
        score: verdict.score,
        reasons: verdict.reasons,
        detail: "疑似广告/引流内容（静态规则）触发自动冷却",
        userText: "🚫 检测到疑似广告/引流内容，账号已临时冷却。",
      };
    } else {
      const rawText = msg.text || msg.caption || "";
      // P0-4 闸门：零信号 + 短文本 不值得推一次推理
      const worthAI = aiGateApplies(msg, verdict, isTrusted);

      if (rawText && worthAI) {
        const aiVerdict = await checkSpamWithAI(env, rawText);
        if (aiVerdict === true) {
          outcome = {
            action: "cooldown",
            score: 99,
            reasons: ["workers_ai:spam"],
            detail: "AI 识别为广告/号商/黑产引流",
            userText: "🚫 检测到疑似广告/黑产引流内容，账号已临时冷却。",
          };
        } else if (aiVerdict === null) {
          // AI 失败兜底：达到 AI 审核条件的消息不自动转发，转人工确认。
          await holdForManualReview(userId, msg, env, topic);
          return;
        }
      }

      if (!outcome && verdict.warned) {
        outcome = {
          action: "drop",
          score: verdict.score,
          reasons: verdict.reasons,
          detail: "疑似广告/引流内容，本条已拦截但未冷却",
          userText: "⛔ 检测到疑似广告特征，本条消息已拦截且未转发。请勿发送链接、联系方式或转发推广内容。",
        };
      }
    }
  }

  if (outcome) {
    await handleSpamOutcome(userId, msg, env, topic, profile, isTrusted, outcome, now);
    return;
  }

  await forwardPrivateMessageToTopic(msg, userId, env, ctx, topic);
}

/**
 * 统一的拦截落地：冷却（一次写 profile + 一次写索引）、通知管理员、回复用户。
 * 原实现在 applyAutoCooldownIfAllowed 里又读一次 profile，等于每条拦截消息多 1 读 1 写。
 */
async function handleSpamOutcome(userId, msg, env, topic, profile, isTrusted, outcome, now) {
  if (outcome.action === "cooldown" && !isTrusted) {
    await applyCooldown(userId, profile, now + SHAW_SETTINGS.antiSpam.cooldownMs, env);
  }
  await notifyAdminSpamIntercept(userId, env, outcome, topic);
  await sendPrivate(env, userId, outcome.userText);
}

/* ============================== 6. 验证码 ============================== */

async function handleCallbackQuery(query, env) {
  const userId = query.from?.id;
  const data = query.data || "";

  if (!userId) {
    await answerCallback(env, query.id, "无效操作");
    return;
  }

  if (data.startsWith("admin_unfreeze|")) {
    await handleAdminUnfreezeCallback(query, env);
    return;
  }

  if (data.startsWith("admin_clean|")) {
    await handleAdminCleanCallback(query, env);
    return;
  }

  if (!data.startsWith("verify|")) {
    await answerCallback(env, query.id, "无效操作");
    return;
  }

  if (Number(query.message?.chat?.id) !== Number(userId)) {
    await answerCallback(env, query.id, "验证来源异常", true);
    return;
  }

  const parts = data.split("|");
  if (parts.length !== 3) {
    await answerCallback(env, query.id, "验证数据异常", true);
    return;
  }

  const [, nonce, selectedRaw] = parts;
  const selectedIndex = Number(selectedRaw);
  if (!Number.isInteger(selectedIndex)) {
    await answerCallback(env, query.id, "选项无效", true);
    return;
  }

  const key = SHAW_KV.verifySession(userId);
  const session = await env.PM.get(key, { type: "json" });
  const now = Date.now();

  if (!session || session.nonce !== nonce || now > session.expiresAt) {
    await answerCallback(env, query.id, "验证已过期，请重新发送 /start", true);
    return;
  }

  if (selectedIndex === session.correctIndex) {
    await markUserVerified(userId, env, now);
    await env.PM.delete(key);
    await answerCallback(env, query.id, "✅ 验证通过");

    if (query.message?.message_id) {
      await editMessage(env, userId, query.message.message_id, "✅ 验证通过。现在你可以正常发送消息了。");
    }
    return;
  }

  session.attempts = Number(session.attempts || 0) + 1;
  if (session.attempts >= session.maxAttempts) {
    // P0-5：这里本来也要读 profile，直接读一次复用
    const profile = await getUserProfile(userId, env);
    await applyCooldown(userId, profile, now + SHAW_SETTINGS.verify.cooldownMs, env);
    await env.PM.delete(key);

    await answerCallback(env, query.id, "验证失败次数过多，请稍后再试", true);
    if (query.message?.message_id) {
      await editMessage(
        env,
        userId,
        query.message.message_id,
        `❌ 验证失败次数过多，已进入冷却。请 ${Math.round(SHAW_SETTINGS.verify.cooldownMs / 60000)} 分钟后再试。`
      );
    }
    return;
  }

  await env.PM.put(key, JSON.stringify(session), { expirationTtl: SHAW_SETTINGS.verify.ttlSec });
  await answerCallback(env, query.id, `答案错误，还剩 ${session.maxAttempts - session.attempts} 次`);
}

async function ensureVerificationPrompt(userId, env) {
  const active = await env.PM.get(SHAW_KV.verifySession(userId), { type: "json" });
  if (active && Date.now() <= active.expiresAt) {
    await sendPrivate(env, userId, "请先完成上方验证题目后再发送消息。");
    return;
  }
  await sendVerificationChallenge(userId, env);
}

async function sendVerificationChallenge(userId, env) {
  const challenge = generateShawChallenge();
  const session = {
    nonce: challenge.nonce,
    correctIndex: challenge.correctIndex,
    options: challenge.options,
    attempts: 0,
    maxAttempts: SHAW_SETTINGS.verify.maxAttempts,
    expiresAt: Date.now() + SHAW_SETTINGS.verify.ttlSec * 1000,
    type: challenge.type,
  };

  await env.PM.put(SHAW_KV.verifySession(userId), JSON.stringify(session), {
    expirationTtl: SHAW_SETTINGS.verify.ttlSec,
  });

  await shawTelegramCall(env, "sendMessage", {
    chat_id: userId,
    text: `🛡️ Shaw 安全验证（${Math.floor(SHAW_SETTINGS.verify.ttlSec / 60)} 分钟内有效）\n\n${challenge.question}`,
    reply_markup: { inline_keyboard: buildVerifyKeyboard(challenge.options, challenge.nonce) },
  });
}

function buildVerifyKeyboard(options, nonce) {
  const cols = 3;
  const rows = [];
  for (let i = 0; i < options.length; i += cols) {
    rows.push(
      options.slice(i, i + cols).map((optionText, idx) => ({
        text: optionText,
        callback_data: `verify|${nonce}|${i + idx}`,
      }))
    );
  }
  return rows;
}

function generateShawChallenge() {
  const useMath = Math.random() < 0.78;
  return useMath ? generateShawMathChallenge() : generateShawCommonSenseChallenge();
}

function generateShawMathChallenge() {
  const style = randomInt(1, 3);
  let question = "";
  let answer = 0;

  if (style === 1) {
    const a = randomInt(5, 35);
    const b = randomInt(1, 20);
    answer = a - b;
    question = `请计算：${a} - ${b} = ?`;
  } else if (style === 2) {
    const a = randomInt(2, 12);
    const b = randomInt(2, 9);
    answer = a * b;
    question = `请计算：${a} × ${b} = ?`;
  } else {
    const a = randomInt(1, 20);
    const b = randomInt(1, 20);
    const c = randomInt(1, 15);
    answer = a + b - c;
    question = `请计算：${a} + ${b} - ${c} = ?`;
  }

  const optionSet = new Set([answer]);
  let guard = 0;
  while (optionSet.size < SHAW_SETTINGS.verify.optionCount && guard < 200) {
    guard += 1;
    const spread = Math.max(6, Math.ceil(Math.abs(answer) * 0.35));
    const offset = randomInt(-spread, spread);
    optionSet.add(Math.max(0, answer + offset));
  }

  const options = shuffleArray([...optionSet]).map((v) => String(v));
  return {
    type: "math",
    question,
    options,
    correctIndex: options.findIndex((v) => Number(v) === answer),
    nonce: createNonce(),
  };
}

function generateShawCommonSenseChallenge() {
  const picked = SHAW_COMMON_SENSE_QUESTIONS[randomInt(0, SHAW_COMMON_SENSE_QUESTIONS.length - 1)];
  const order = shuffleArray([0, 1, 2, 3]);
  return {
    type: "general",
    question: `常识题：${picked.question}`,
    options: order.map((idx) => picked.options[idx]),
    correctIndex: order.findIndex((idx) => idx === picked.correctIndex),
    nonce: createNonce(),
  };
}

async function markUserVerified(userId, env, now) {
  const profile = await getUserProfile(userId, env);
  profile.verified = true;
  profile.verifiedAt = now;
  profile.cooldownUntil = 0;
  profile.cooldownKey = "";
  await setUserProfile(userId, profile, env);
}

/* ============================== 7. 用户档案 / 冷却索引 ============================== */

async function getUserProfile(userId, env) {
  const raw = await env.PM.get(SHAW_KV.userProfile(userId), { type: "json" });
  return {
    verified: raw?.verified === true,
    verifiedAt: Number(raw?.verifiedAt || 0),
    cooldownUntil: Number(raw?.cooldownUntil || 0),
    cooldownKey: typeof raw?.cooldownKey === "string" ? raw.cooldownKey : "",
    trusted: raw?.trusted === true,
    trustedAt: Number(raw?.trustedAt || 0),
    trustedBy: Number(raw?.trustedBy || 0),
  };
}

async function setUserProfile(userId, profile, env) {
  // BUG-5：加 TTL，避免用户数据无限累积
  await env.PM.put(SHAW_KV.userProfile(userId), JSON.stringify(profile), {
    expirationTtl: SHAW_SETTINGS.profileTtlSec,
  });
}

/** 冷却 = profile 写一次 + 索引写一次；旧索引顺手删掉。 */
async function applyCooldown(userId, profile, until, env) {
  if (profile.trusted === true) return false;

  const oldKey = profile.cooldownKey || "";
  const newKey = SHAW_KV.cooldownIndex(until, userId);
  const ttl = Math.max(60, Math.ceil((until - Date.now()) / 1000));

  profile.cooldownUntil = until;
  profile.cooldownKey = newKey;

  // P1-5：写冷却的同时维护索引，/cl 才能一次列举搞定
  await env.PM.put(newKey, String(userId), { expirationTtl: ttl });
  await setUserProfile(userId, profile, env);
  if (oldKey && oldKey !== newKey) await deleteKV(env, oldKey);
  return true;
}

async function clearCooldown(userId, profile, env) {
  if (!profile.cooldownUntil || profile.cooldownUntil <= Date.now()) return false;
  const oldKey = profile.cooldownKey || "";
  profile.cooldownUntil = 0;
  profile.cooldownKey = "";
  await setUserProfile(userId, profile, env);
  if (oldKey) await deleteKV(env, oldKey);
  return true;
}

async function unfreezeUser(userId, env) {
  const profile = await getUserProfile(userId, env);
  return clearCooldown(userId, profile, env);
}

async function setUserTrust(userId, trusted, operatorId, env) {
  const profile = await getUserProfile(userId, env);
  if (!profile.verified) return false;
  profile.trusted = trusted === true;
  profile.trustedAt = profile.trusted ? Date.now() : 0;
  profile.trustedBy = profile.trusted ? Number(operatorId || 0) : 0;
  await setUserProfile(userId, profile, env);
  if (profile.trusted) await clearCooldown(userId, profile, env);
  return true;
}

/* ============================== 8. 限频 / 状态判定 ============================== */

/**
 * P0-2：所有窗口合并到一个 key。
 * 注意：KV 无原子递增，且单 key 写有 1 次/秒的软上限，这里只做「尽力而为」的限频。
 * 需要强一致请把这部分搬进 Durable Object（每用户一个 stub，天然串行）。
 */
async function consumeRateLimit(userId, rules, env, nowMs) {
  const key = SHAW_KV.rateLimit(userId);
  const nowSec = Math.floor(nowMs / 1000);
  const state = (await env.PM.get(key, { type: "json" })) || {};
  const next = {};

  for (const rule of rules) {
    const bucket = Math.floor(nowSec / rule.windowSec);
    const cur = state[rule.windowSec];
    const count = cur && cur.b === bucket ? Number(cur.n || 0) : 0;
    // 超额直接 return，不产生写入
    if (count >= rule.limit) return false;
    next[rule.windowSec] = { b: bucket, n: count + 1 };
  }

  const maxWindow = Math.max(...rules.map((r) => r.windowSec));
  await env.PM.put(key, JSON.stringify(next), { expirationTtl: Math.max(60, maxWindow + 5) });
  return true;
}

/**
 * P0-1：重复刷屏 + 广告打分共用一次「读-改-写」。
 * 原实现两个函数操作同一个 key，各读各写，且后者会把前者刚写的值原样覆盖回去。
 */
async function evaluateSpam(userId, msg, isNewUser, env, now) {
  const key = SHAW_KV.spamState(userId);
  const raw = await env.PM.get(key, { type: "json" });
  const state = ensureSpamStateShape(raw);

  // --- 重复刷屏 ---
  const normalized = normalizeText(msg.text || "");
  const hash = normalized ? simpleHash(normalized) : "";
  let repeatBlocked = false;

  if (hash) {
    if (hash === state.hash && now - state.lastAt <= SHAW_SETTINGS.antiSpam.repeatWindowMs) {
      state.count += 1;
    } else {
      state.hash = hash;
      state.count = 1;
    }
    repeatBlocked = state.count >= SHAW_SETTINGS.antiSpam.repeatThreshold;
  }

  // --- 广告打分 ---
  const { score, reasons } = scoreSpamSignals(msg, isNewUser);
  const hardScore = isNewUser ? SHAW_SETTINGS.antiSpam.hardScoreNew : SHAW_SETTINGS.antiSpam.hardScoreNormal;
  const softScore = isNewUser ? SHAW_SETTINGS.antiSpam.softScoreNew : SHAW_SETTINGS.antiSpam.softScoreNormal;
  const riskHitLimit = isNewUser
    ? SHAW_SETTINGS.antiSpam.riskThresholdHitsNew
    : SHAW_SETTINGS.antiSpam.riskThresholdHitsNormal;

  if (now - Number(state.riskWindowStart || 0) > SHAW_SETTINGS.antiSpam.riskWindowMs) {
    state.riskWindowStart = now;
    state.riskHits = 0;
  }

  let adBlocked = false;
  let warned = false;

  if (score >= hardScore) {
    state.riskHits += 1;
    adBlocked = true;
  } else if (score >= softScore) {
    state.riskHits += 1;
    if (state.riskHits >= riskHitLimit) adBlocked = true;
    else warned = true;
  } else if (state.riskHits > 0) {
    state.riskHits = Math.max(0, state.riskHits - 1);
  }

  // 零信号且无文本的纯媒体消息不必回写（省一次写）
  const dirty = Boolean(hash) || score > 0 || state.riskHits > 0 || repeatBlocked;
  if (dirty) {
    state.lastAt = now;
    await env.PM.put(key, JSON.stringify(state), { expirationTtl: 24 * 3600 });
  }

  return {
    repeatBlocked,
    repeatReasons: repeatBlocked ? [`repeat:text:${state.count}`] : [],
    adBlocked,
    warned,
    score,
    reasons,
  };
}

function ensureSpamStateShape(raw) {
  return {
    hash: typeof raw?.hash === "string" ? raw.hash : "",
    count: Number(raw?.count || 0),
    lastAt: Number(raw?.lastAt || 0),
    riskHits: Number(raw?.riskHits || 0),
    riskWindowStart: Number(raw?.riskWindowStart || 0),
  };
}

const RISKY_ENTITY_TYPES = new Set(["url", "text_link", "mention", "phone_number"]);

function scoreSpamSignals(msg, isNewUser = false) {
  let score = 0;
  const reasons = [];
  const text = (msg.text || msg.caption || "").trim();
  const normalized = normalizeText(text);
  const compact = compactForKeywordMatch(normalized);
  const contactPhone = msg.contact?.phone_number || "";
  const contactName = [msg.contact?.first_name, msg.contact?.last_name].filter(Boolean).join(" ");

  if (isForwardedMessage(msg)) {
    score += 4;
    reasons.push("forwarded:4");
  }
  if (msg.contact) {
    score += 2;
    reasons.push("contact:2");
  }
  if (contactPhone && /\d[\d\s()+-]{6,}/.test(contactPhone)) {
    score += 2;
    reasons.push("contact_phone:2");
  }
  if (contactName && /(群发|引流|广告|推广|接群|接私|搜索|海搜)/i.test(normalizeText(contactName))) {
    score += 2;
    reasons.push("contact_name:2");
  }
  if (msg.via_bot) {
    score += 2;
    reasons.push("via_bot:2");
  }

  const entities = [...(msg.entities || []), ...(msg.caption_entities || [])];
  const riskyEntities = entities.filter((e) => RISKY_ENTITY_TYPES.has(e.type));
  if (riskyEntities.length > 0) {
    const entityScore = Math.min(3, riskyEntities.length);
    score += entityScore;
    reasons.push(`entity:${riskyEntities.map((e) => e.type).join(",")}:${entityScore}`);
  }

  if (/(https?:\/\/|t\.me\/|telegram\.me\/|tg:\/\/|telegra\.ph\/)/i.test(normalized)) {
    score += 3;
    reasons.push("link:3");
  }
  if (/@[\p{L}\p{N}_]{5,}/u.test(normalized)) {
    score += 2;
    reasons.push("mention_text:2");
  }

  const AD_KEYWORDS = /(群发|引流|广告|推广|全网覆盖|自动群发|兼职|返利|代发|私聊我|联系我|日入|搜索|海搜)/i;
  const AD_CONTACT_KEYWORDS = /(群发|引流|广告|推广|全网覆盖|自动群发|兼职|返利|代发|私聊我|联系我|微信|weixin|vx|v信|搜索|海搜)/i;
  if (AD_KEYWORDS.test(normalized) || AD_CONTACT_KEYWORDS.test(compact)) {
    score += 2;
    reasons.push("keyword:ad_contact:2");
  }

  if (isNewUser && msg.document) {
    score += 2;
    reasons.push("new_user_document:2");
  }
  if (isNewUser && msg.video) {
    score += 1;
    reasons.push("new_user_video:1");
  }
  // 新用户的图片消息一律提示受限：不论是否附带文字，避免图内广告借正常文字绕过。
  if (isNewUser && msg.photo?.length) {
    score += 1;
    reasons.push("new_user_photo:1");
  }

  return { score, reasons };
}

/** P0-5：topic 由调用方透传，不再每次重读 KV。 */
async function notifyAdminSpamIntercept(userId, env, verdict, topic) {
  try {
    if (!topic || !topic.threadId) return;
    if (verdict.action === "drop_none") return;

    const simplifiedReasons = [];
    for (const r of verdict.reasons || []) {
      if (r.startsWith("forwarded")) simplifiedReasons.push("发送了转发消息");
      else if (r.startsWith("via_bot")) simplifiedReasons.push("使用了内联机器人");
      else if (r.includes("url") || r.includes("link") || r.includes("t.me")) simplifiedReasons.push("包含网址或链接");
      else if (r.includes("mention") || r.includes("phone")) simplifiedReasons.push("包含 @提及 或电话号码");
      else if (r.includes("keyword")) simplifiedReasons.push("包含广告关键词");
      else if (r.startsWith("contact")) simplifiedReasons.push("包含联系人信息");
      else if (r.startsWith("new_user_non_text")) simplifiedReasons.push("新用户仅允许纯文字");
      else if (r.startsWith("new_user_")) simplifiedReasons.push("新用户受限媒体");
      else if (r === "workers_ai:spam") simplifiedReasons.push("AI识别为垃圾广告");
      else if (r.startsWith("repeat:text")) simplifiedReasons.push("重复刷屏");
      else simplifiedReasons.push("触发风控规则");
    }

    const uniqueReasons = [...new Set(simplifiedReasons)];
    const actionDesc = verdict.action === "cooldown" ? "已触发冷却禁言" : "已拦截单条消息";
    // BUG-10：拼进 HTML 的动态内容统一转义
    const logText =
      `⚠️ <b>[系统提示]</b> 消息已被拦截（动作: <code>${escapeHtml(actionDesc)}</code> | ` +
      `原因: <b>${escapeHtml(uniqueReasons.join("、"))}</b>）`;

    await shawTelegramCall(env, "sendMessage", {
      chat_id: Number(env.SUPERGROUP_ID),
      text: logText,
      parse_mode: "HTML",
      message_thread_id: topic.threadId,
    });
  } catch (e) {
    console.error("发送管理员拦截通知失败:", e?.message || e);
  }
}

function isPureTextMessage(msg) {
  if (typeof msg?.text !== "string" || msg.text.trim().length === 0) return false;
  const nonTextFields = [
    "photo", "video", "document", "animation", "audio", "voice", "video_note", "sticker",
    "contact", "location", "venue", "poll", "dice", "game", "invoice", "successful_payment",
    "passport_data", "web_app_data", "checklist", "story", "new_chat_members", "left_chat_member",
    "new_chat_title", "new_chat_photo", "delete_chat_photo", "group_chat_created",
    "supergroup_chat_created", "channel_chat_created", "message_auto_delete_timer_changed",
    "forum_topic_created", "forum_topic_edited", "forum_topic_closed", "forum_topic_reopened",
    "general_forum_topic_hidden", "general_forum_topic_unhidden", "video_chat_scheduled",
    "video_chat_started", "video_chat_ended", "video_chat_participants_invited", "write_access_allowed",
    "users_shared", "chat_shared", "gift", "unique_gift", "paid_media", "giveaway_created",
    "giveaway", "giveaway_winners", "giveaway_completed", "boost_added", "refunded_payment",
  ];
  return nonTextFields.every((field) => msg[field] == null);
}

function isForwardedMessage(msg) {
  const isStdForward = Boolean(
    msg.forward_origin ||
      msg.forward_from ||
      msg.forward_from_chat ||
      msg.forward_sender_name ||
      msg.forward_date ||
      msg.is_automatic_forward
  );
  const isSpecialComponent = Boolean(msg.checklist || msg.poll || msg.story);
  return isStdForward || isSpecialComponent;
}

/* ============================== 9. 私聊 → 话题 ============================== */

async function forwardPrivateMessageToTopic(msg, userId, env, ctx, topicInput) {
  const topic = topicInput?.threadId ? topicInput : await getOrCreateUserTopic(msg, userId, env);
  if (!topic) return;

  if (topic.closed) {
    await sendPrivate(env, userId, "🚫 当前对话已被管理员关闭。");
    return;
  }

  if (topicInput?.threadId) await syncReverseMapping(topic.threadId, userId, env);

  if (msg.media_group_id) {
    await collectAndFlushMediaGroup(msg, env, ctx, {
      direction: "p2t",
      targetChatId: Number(env.SUPERGROUP_ID),
      threadId: topic.threadId,
    });
    return;
  }

  const forwarded = await shawTelegramCall(env, "forwardMessage", {
    chat_id: Number(env.SUPERGROUP_ID),
    from_chat_id: userId,
    message_id: msg.message_id,
    message_thread_id: topic.threadId,
  });

  // 话题被删 → 转发成功但掉进 General，或直接 400 报 thread not found
  const droppedInGeneral = forwarded.ok === true && !forwarded.result?.message_thread_id;

  if (forwarded.ok && !droppedInGeneral) return;

  const handled = await recreateTopicAndRefwd(msg, userId, env, forwarded, topic);
  if (!handled) {
    // BUG-3：非「话题失效」类失败（5xx / 429 / 网络抖动）不再误删映射、不再强制重新验证
    console.error("转发失败:", forwarded?.error_code, forwarded?.description);
    await sendPrivate(env, userId, "⚠️ 消息转发失败，请稍后重试。");
    await alertAdmin(
      env,
      `⚠️ <b>转发到话题失败</b>\nUID <code>${userId}</code>\n` +
        `<code>${escapeHtml(String(forwarded?.description || "unknown").slice(0, 160))}</code>`
    );
  }
}

async function getOrCreateUserTopic(msg, userId, env) {
  const existing = await env.PM.get(SHAW_KV.topicByUser(userId), { type: "json" });
  if (existing?.threadId) {
    await syncReverseMapping(existing.threadId, userId, env);
    return existing;
  }

  return withTopicCreateGuard(userId, env, async () => {
    const latest = await env.PM.get(SHAW_KV.topicByUser(userId), { type: "json" });
    if (latest?.threadId) return latest;

    const title = buildTopicTitle(msg);
    const created = await shawTelegramCall(env, "createForumTopic", {
      chat_id: Number(env.SUPERGROUP_ID),
      name: title,
    });
    if (!created.ok) throw new Error(`创建话题失败: ${created.description}`);

    const record = {
      userId,
      threadId: created.result.message_thread_id,
      title,
      closed: false,
      createdAt: Date.now(),
    };
    await env.PM.put(SHAW_KV.topicByUser(userId), JSON.stringify(record));
    await env.PM.put(SHAW_KV.userByThread(record.threadId), String(userId));
    return record;
  });
}

async function syncReverseMapping(threadId, userId, env) {
  const reverse = Number((await env.PM.get(SHAW_KV.userByThread(threadId))) || 0);
  if (reverse !== userId) {
    await env.PM.put(SHAW_KV.userByThread(threadId), String(userId));
  }
}

/**
 * 只在「话题确实失效」时才重置会话。
 * 原实现把所有 forwarded.ok === false 都当成话题失效 → ，
 * 一次 Telegram 5xx 就会删映射并把用户打回重新验证。
 */
async function recreateTopicAndRefwd(msg, userId, env, forwarded, topic) {
  const desc = String(forwarded?.description || "").toLowerCase();
  const topicGone =
    (forwarded?.error_code === 400 && /(thread|topic|not found)/.test(desc)) ||
    (forwarded?.ok === true && !forwarded?.result?.message_thread_id);

  if (!topicGone) return false;

  if (forwarded.ok && forwarded.result?.message_id) {
    await shawTelegramCall(env, "deleteMessage", {
      chat_id: Number(env.SUPERGROUP_ID),
      message_id: forwarded.result.message_id,
    });
  }

  await env.PM.delete(SHAW_KV.topicByUser(userId));
  if (topic?.threadId) await env.PM.delete(SHAW_KV.userByThread(topic.threadId));

  await resetUserVerification(userId, env);
  await sendPrivate(env, userId, "⚠️ 当前对话暂不可用，请稍后再试。");
  return true;
}

function buildTopicTitle(msg) {
  const from = msg.from || {};
  const chat = msg.chat || {};
  const name = String(from.first_name || chat.first_name || "User").trim() || "User";
  const id = from.id || chat.id;
  return `${name} #${id}`.slice(0, 64);
}

/* ============================== 10. 超级群：无话题控制命令 ============================== */

async function handleSupergroupControlCommand(msg, env) {
  const parsed = parseCommand(msg.text);
  if (!parsed) return;

  const groupId = Number(env.SUPERGROUP_ID);
  if (!(await isGroupAdmin(env, groupId, msg.from?.id))) {
    await shawTelegramCall(env, "sendMessage", { chat_id: groupId, text: "仅管理员可用。" });
    return;
  }

  const rawUid = parsed.args[0] || "";
  const uid = /^[1-9]\d*$/.test(rawUid) && Number.isSafeInteger(Number(rawUid)) ? Number(rawUid) : 0;

  switch (parsed.cmd) {
    case "help":
      await sendAdminHelp(env);
      return;

    case "cl":
    case "cool":
      await sendCooldownList(env);
      return;

    case "uf": {
      const ok = uid ? await unfreezeUser(uid, env) : false;
      await shawTelegramCall(env, "sendMessage", {
        chat_id: groupId,
        text: !uid ? "用法：/uf <uid>" : ok ? `✅ 已解封 UID ${uid}` : `⚠️ UID ${uid} 当前无冷却或不存在`,
      });
      return;
    }

    case "kvstat": {
      const report = await kvStat(env);
      await shawTelegramCall(env, "sendMessage", {
        chat_id: groupId,
        text: `📦 KV 键统计\n\n${report}`,
      });
      return;
    }

    case "kvclean": {
      const report = await kvClean(env);
      await shawTelegramCall(env, "sendMessage", {
        chat_id: groupId,
        text: `🧹 KV 本批清理结果\n\n${report}`,
      });
      return;
    }

    case "trust": {
      const ok = uid ? await setUserTrust(uid, true, msg.from?.id, env) : false;
      await shawTelegramCall(env, "sendMessage", {
        chat_id: groupId,
        text: ok ? `✅ 已加入信任列表 UID ${uid}` : `⚠️ UID ${uid} 未验证或无效`,
      });
      return;
    }

    case "untrust": {
      const ok = uid ? await setUserTrust(uid, false, msg.from?.id, env) : false;
      await shawTelegramCall(env, "sendMessage", {
        chat_id: groupId,
        text: ok ? `✅ 已取消信任 UID ${uid}` : `⚠️ UID ${uid} 无效`,
      });
      return;
    }

    case "clean": {
      const stats = uid ? await cleanupUserScopedData(uid, env) : null;
      await shawTelegramCall(env, "sendMessage", {
        chat_id: groupId,
        text: stats ? `✅ 已清理 UID ${uid} 的关联数据（${stats.deleted} 项）` : `⚠️ UID ${uid} 无效`,
      });
      return;
    }

    case "aitest": {
      const sample = parsed.args.join(" ").trim();
      if (sample.length < SHAW_SETTINGS.ai.minChars) {
        await shawTelegramCall(env, "sendMessage", {
          chat_id: groupId,
          text: "用法：/aitest <至少 4 字符的文本>\n直接调用当前模型，不读取判定缓存。",
        });
        return;
      }
      const started = Date.now();
      const spam = await checkSpamWithAI(env, sample, { useCache: false });
      const status = !env.AI ? "未绑定 Workers AI" : spam === null
        ? "检测失败，请检查模型配置或 Worker 日志"
        : spam ? "违规(YES)" : "正常(NO)";
      await shawTelegramCall(env, "sendMessage", {
        chat_id: groupId,
        text: `🧪 AI 判定：${status}\n耗时 ${Date.now() - started}ms\n模型：${env.AI_MODEL || DEFAULT_AI_MODEL}`,
      });
      return;
    }

    default:
      return;
  }
}

async function handleAdminUnfreezeCallback(query, env) {
  const groupId = Number(env.SUPERGROUP_ID);
  if (Number(query.message?.chat?.id) !== groupId) return;
  if (!(await isGroupAdmin(env, groupId, query.from?.id))) return;

  const uid = Number((query.data || "").split("|")[1]);
  const ok = uid ? await unfreezeUser(uid, env) : false;
  await answerCallback(env, query.id, ok ? `已解封 ${uid}` : "该用户当前无冷却");
}

async function handleAdminCleanCallback(query, env) {
  const groupId = Number(env.SUPERGROUP_ID);
  if (Number(query.message?.chat?.id) !== groupId) return;
  if (!(await isGroupAdmin(env, groupId, query.from?.id))) return;

  const uid = Number((query.data || "").split("|")[1]);
  const stats = uid ? await cleanupUserScopedData(uid, env) : null;
  await answerCallback(env, query.id, stats ? `已清理 ${uid}（${stats.deleted} 项）` : "无效 UID");
}

async function sendAdminHelp(env) {
  await shawTelegramCall(env, "sendMessage", {
    chat_id: Number(env.SUPERGROUP_ID),
    text: [
      "🛠️ 管理员命令帮助",
      "",
      "/help - 查看本帮助",
      "/cl 或 /cool - 查看冷却用户列表（点按钮即可解封）",
      "/uf <uid> - 在主群解除指定 UID 冷却",
      "/trust <uid> - 手动信任用户",
      "/untrust <uid> - 取消手动信任",
      "/clean <uid> - 清理用户状态数据",
      "/aitest <文本> - 测试 AI 风控是否可用",
      "/kvstat - 统计 KV 各类键数量（精确）",
      "/kvclean - 删除已失效的残留键",
      "",
      "话题内可直接用：/close /open /uf /trust /untrust（无需写 UID）",
      "解封：主群 /uf <uid>、/cl 按钮，或在该用户话题内发 /uf",
    ].join("\n"),
  });
}

async function sendCooldownList(env) {
  const now = Date.now();
  const { users, migrationPending } = await listCoolingUsers(env, now);
  if (users.length === 0) {
    await shawTelegramCall(env, "sendMessage", {
      chat_id: Number(env.SUPERGROUP_ID),
      text: migrationPending
        ? "冷却索引正在分批回填，本次列表可能不完整；稍后再执行 /cl。"
        : "当前没有处于冷却中的用户。",
    });
    return;
  }

  const top = users.slice(0, 20);
  await shawTelegramCall(env, "sendMessage", {
    chat_id: Number(env.SUPERGROUP_ID),
    text:
      `⏳ 冷却列表（共 ${users.length} 人）：\n` +
      top.map((u, i) => `${i + 1}. UID ${u.uid}（剩余 ${u.leftMin} 分钟）`).join("\n") +
      (migrationPending ? "\n\n⚠️ 旧数据索引仍在分批回填；稍后再执行 /cl 查看完整列表。" : ""),
    reply_markup: {
      inline_keyboard: top.map((u) => [{ text: `解封 ${u.uid}`, callback_data: `admin_unfreeze|${u.uid}` }]),
    },
  });
}

/**
 * P1-5：日常列表只读取冷却索引；旧用户的索引迁移按 KV 页分批回填。
 */
async function listCoolingUsers(env, now) {
  const byUser = new Map();
  let cursor;

  // 每次只回填一页，游标持久化，避免大用户量下单次 /cl 扫完整个档案前缀。
  const migration = await backfillCooldownIndex(env, now);

  do {
    const page = await env.PM.list({ prefix: SHAW_PREFIX.cooldown, cursor });
    for (const { name } of page.keys) {
      const parts = name.split(":");
      const expireAt = Number(parts[2]);
      const uid = Number(parts[3]);
      if (!uid || !Number.isSafeInteger(expireAt) || expireAt <= now) continue;
      const leftMin = Math.ceil((expireAt - now) / 60000);
      byUser.set(uid, Math.max(leftMin, byUser.get(uid) || 0));
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  return {
    users: Array.from(byUser, ([uid, leftMin]) => ({ uid, leftMin })).sort((a, b) => b.leftMin - a.leftMin),
    migrationPending: !migration.complete,
  };
}

/**
 * 分页迁移旧冷却档案。每次 /cl 最多读取一页 profile，KV 游标写入独立键，重复页处理是幂等的。
 */
async function backfillCooldownIndex(env, now) {
  if (await env.PM.get(SHAW_KV.coolIndexMigrated())) return { complete: true, migrated: 0 };
  const cursorKey = SHAW_KV.coolIndexCursor();
  const savedCursor = await env.PM.get(cursorKey);
  const page = await env.PM.list({
    prefix: SHAW_PREFIX.user,
    ...(savedCursor ? { cursor: savedCursor } : {}),
    limit: 100,
  });
  let migrated = 0;
  for (const { name } of page.keys) {
    if (!name.endsWith(":profile")) continue;
    const uid = Number(name.split(":")[2]);
    if (!uid) continue;

    const profile = await env.PM.get(name, { type: "json" });
    const until = Number(profile?.cooldownUntil || 0);
    if (until <= now) continue;

    const key = SHAW_KV.cooldownIndex(until, uid);
    if (profile.cooldownKey === key) continue;

    await env.PM.put(key, String(uid), {
      expirationTtl: Math.max(60, Math.ceil((until - now) / 1000)),
    });
    profile.cooldownKey = key;
    await env.PM.put(name, JSON.stringify(profile), {
      expirationTtl: SHAW_SETTINGS.profileTtlSec,
    });
    migrated += 1;
  }

  const complete = page.list_complete === true;
  if (complete) {
    await env.PM.put(SHAW_KV.coolIndexMigrated(), "1");
    await deleteKV(env, cursorKey);
    if (migrated) console.log(`冷却索引回填完成，迁移 ${migrated} 人`);
  } else {
    if (!page.cursor) throw new Error("冷却索引回填缺少 KV 分页游标");
    await env.PM.put(cursorKey, page.cursor, { expirationTtl: 30 * 24 * 60 * 60 });
    console.log(`冷却索引回填未完成，本页迁移 ${migrated} 人，下次 /cl 继续`);
  }
  return { complete, migrated };
}

/* ============================== 10.6 KV 统计与清理 ============================== */

/** 完整翻页统计某个前缀下的键数量 */
async function countPrefix(env, prefix) {
  let total = 0;
  let cursor;
  do {
    const page = await env.PM.list({ prefix, cursor });
    total += page.keys.length;
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return total;
}

/** /kvstat：完整遍历每个前缀，精确统计各类键数量 */
async function kvStat(env) {
  const lines = [];
  let sum = 0;

  for (const group of KV_STAT_GROUPS) {
    const n = await countPrefix(env, group.prefix);
    sum += n;
    lines.push(`  ${group.label}：${n}`);
  }

  lines.push("");
  lines.push(`  合计：${sum}`);
  lines.push("");
  lines.push("  带 TTL 的键（验证、限频、风控、相册、AI 缓存）KV 会自动过期删除。");
  lines.push("  话题映射不设 TTL；新版写入的用户档案有效期为 180 天。/kvclean 不删除这两类键。");
  return lines.join("\n");
}

/**
 * /kvclean：每类每次最多检查 100 个键，游标持久化，避免大 KV 前缀反复从第一页开始。
 *
 * 白名单（其余一律不碰）：
 *   1. 过期冷却索引 —— 到期时间编码在键名里，甚至不需要读值
 *   2. 超时相册缓冲 —— 值里带 at，超过 10 分钟即视为失效
 *   3. 残留话题创建锁 —— expiresAt 已过
 *   4. 过期验证会话 —— expiresAt 已过
 * 绝不删除：用户档案、话题映射（正反双向）、风控状态、信任标记。
 */
async function kvClean(env) {
  const now = Date.now();
  const key = SHAW_KV.kvCleanCursor();
  const saved = (await env.PM.get(key, { type: "json" })) || {};
  const progress = { ...saved };
  const mediaCutoff = now - 10 * 60 * 1000;
  const buckets = [
    ["cooldown", SHAW_PREFIX.cooldown, "过期冷却索引", null],
    ["media", SHAW_PREFIX.mediaGroup, "超时相册缓冲", (r) => r != null && Number.isFinite(Number(r.at ?? r.lastAt)) && Number(r.at ?? r.lastAt) < mediaCutoff],
    ["lock", SHAW_PREFIX.lock, "残留话题锁", (r) => r != null && Number.isFinite(Number(r.expiresAt)) && Number(r.expiresAt) <= now],
    ["verify", SHAW_PREFIX.verify, "过期验证会话", (r) => r != null && Number.isFinite(Number(r.expiresAt)) && Number(r.expiresAt) <= now],
  ];
  const lines = [];
  for (const [field, prefix, label, expired] of buckets) {
    if (progress[field] === true) continue;
    const cursor = progress[field];
    const page = await env.PM.list({ prefix, ...(cursor ? { cursor } : {}), limit: 100 });
    let removed = 0;
    let failed = 0;
    for (const { name } of page.keys) {
      let expiredKey;
      if (expired) {
        const record = await env.PM.get(name, { type: "json" });
        // list 与 get 可见性可能不同；读不到值并不代表该键已过期。
        expiredKey = record != null && expired(record);
      } else {
        const match = /^shaw:cool:(\d{13}):[1-9]\d*$/.exec(name);
        expiredKey = match !== null && Number(match[1]) <= now;
      }
      if (!expiredKey) continue;
      if (await deleteKV(env, name)) removed += 1;
      else failed += 1;
    }
    if (!page.list_complete && !page.cursor) failed += 1;
    lines.push(`  ${label}：删除 ${removed} 项${failed ? `，失败 ${failed} 项（游标未推进）` : ""}`);
    if (failed) continue;
    if (page.list_complete) progress[field] = true;
    else if (page.cursor) progress[field] = page.cursor;
  }

  const pending = buckets.filter(([field]) => progress[field] !== true);
  if (pending.length) {
    await env.PM.put(key, JSON.stringify(progress), { expirationTtl: 30 * 24 * 60 * 60 });
    lines.push(`\n尚未完成：${pending.map(([, , label]) => label).join("、")}。稍后再次执行 /kvclean 继续。`);
  } else {
    if (!(await deleteKV(env, key))) {
      lines.push("\n本轮扫描已完成，但未能重置游标；稍后重新执行。");
    } else {
      lines.push("\n本轮扫描已完成。不会删除话题映射或用户档案。");
    }
  }
  return lines.join("\n");
}

/* ============================== 11. 管理员鉴权（带缓存） ============================== */

const adminCache = new Map();

async function isGroupAdmin(env, groupId, userId) {
  if (!userId) return false;

  const cacheKey = `${groupId}:${userId}`;
  const hit = adminCache.get(cacheKey);
  if (hit && Date.now() - hit.at < SHAW_SETTINGS.adminCacheTtlMs) return hit.ok;

  const res = await shawTelegramCall(env, "getChatMember", { chat_id: groupId, user_id: userId });
  const ok = ["creator", "administrator"].includes(res?.result?.status);

  if (adminCache.size > 500) adminCache.clear();
  adminCache.set(cacheKey, { ok, at: Date.now() });
  return ok;
}

/* ============================== 12. 超级群话题 → 私聊 ============================== */

async function handleSupergroupThreadMessage(msg, env, ctx) {
  const threadId = msg.message_thread_id;
  const userId = Number((await env.PM.get(SHAW_KV.userByThread(threadId))) || 0);
  if (!userId) return;

  const groupId = Number(env.SUPERGROUP_ID);
  const parsed = parseCommand(msg.text);

  // Telegram 原生“关闭/重新打开话题”会以服务消息送达；先同步 KV，再处理普通转发。
  if (msg.forum_topic_closed) {
    await setTopicClosedByThread(threadId, true, env);
    return;
  }
  if (msg.forum_topic_reopened) {
    await setTopicClosedByThread(threadId, false, env);
    return;
  }

  // 关闭话题后仍允许管理员在群内执行 /open，但普通回复和相册不得再转发给用户。
  const topic = await env.PM.get(SHAW_KV.topicByUser(userId), { type: "json" });
  if (topic?.threadId === threadId && topic.closed === true) {
    const isAdminOpenCommand = parsed?.cmd === "open" && (await isGroupAdmin(env, groupId, msg.from?.id));
    if (!isAdminOpenCommand) return;
  }

  // P0-3：只有命令消息才需要打一次 getChatMember，
  // 原实现每条话题内消息都校验一次管理员。
  if (parsed && THREAD_ADMIN_COMMANDS.has(parsed.cmd)) {
    if (!(await isGroupAdmin(env, groupId, msg.from?.id))) return;

    switch (parsed.cmd) {
      case "close":
        await setTopicClosedByThread(threadId, true, env);
        await shawTelegramCall(env, "closeForumTopic", { chat_id: groupId, message_thread_id: threadId });
        return;

      case "open":
        await setTopicClosedByThread(threadId, false, env);
        await shawTelegramCall(env, "reopenForumTopic", { chat_id: groupId, message_thread_id: threadId });
        return;

      case "uf": {
        const ok = await unfreezeUser(userId, env);
        await shawTelegramCall(env, "sendMessage", {
          chat_id: groupId,
          message_thread_id: threadId,
          text: ok ? `✅ 已解封 UID ${userId}` : `⚠️ UID ${userId} 当前无冷却`,
        });
        return;
      }

      case "trust": {
        const ok = await setUserTrust(userId, true, msg.from?.id, env);
        await shawTelegramCall(env, "sendMessage", {
          chat_id: groupId,
          message_thread_id: threadId,
          text: ok ? `✅ 已将当前话题用户 (UID ${userId}) 加入信任列表` : "⚠️ 操作失败，该用户可能未验证或无效",
        });
        return;
      }

      case "untrust": {
        const ok = await setUserTrust(userId, false, msg.from?.id, env);
        await shawTelegramCall(env, "sendMessage", {
          chat_id: groupId,
          message_thread_id: threadId,
          text: ok ? `✅ 已取消当前话题用户 (UID ${userId}) 的信任` : "⚠️ 操作失败",
        });
        return;
      }

      default:
        return;
    }
  }

  if (msg.media_group_id) {
    await collectAndFlushMediaGroup(msg, env, ctx, {
      direction: "t2p",
      targetChatId: userId,
      threadId: null,
    });
    return;
  }

  await shawTelegramCall(env, "copyMessage", {
    chat_id: userId,
    from_chat_id: groupId,
    message_id: msg.message_id,
  });
}

async function setTopicClosedByThread(threadId, closed, env) {
  const userId = Number((await env.PM.get(SHAW_KV.userByThread(threadId))) || 0);
  if (!userId) return;

  const key = SHAW_KV.topicByUser(userId);
  const topic = await env.PM.get(key, { type: "json" });
  if (!topic) return;

  topic.closed = closed === true;
  await env.PM.put(key, JSON.stringify(topic));
}

/* ============================== 13. 用户数据清理 ============================== */

/**
 * BUG-9：原实现只删 profile / verify / spam 三个键，
 * 限频键、冷却索引键留着，用户「被清理」后其实还在冷却、还在限频。
 * 话题映射有意保留——否则群里的历史话题会变成孤儿。
 */
async function cleanupUserScopedData(userId, env) {
  const profile = await getUserProfile(userId, env);
  const keys = [
    SHAW_KV.userProfile(userId),
    SHAW_KV.verifySession(userId),
    SHAW_KV.spamState(userId),
    SHAW_KV.rateLimit(userId),
    SHAW_KV.topicCreateLock(userId),
  ];
  if (profile.cooldownKey) keys.push(profile.cooldownKey);

  let deleted = 0;
  for (const key of keys) {
    if (await deleteKV(env, key)) deleted += 1;
  }
  return { deleted, hasMore: false };
}

/* ============================== 14. 媒体组 ============================== */

/**
 * P1-3：原实现把整个相册塞进一个 KV 值里反复覆盖，
 * 且每张图都排一个 sleep(2000) 的 waitUntil。KV 最终一致 →
 * 后到的图片可能写到别的 colo，flush 读到不完整快照，相册静默丢图。
 * 现在每张图一个独立键，flush 用前缀列举组装，且只让「最后入队」的那个 flusher 干活。
 */
async function collectAndFlushMediaGroup(msg, env, ctx, { direction, targetChatId, threadId }) {
  const media = extractMedia(msg);

  if (!media) {
    const payload = { chat_id: targetChatId, from_chat_id: msg.chat.id, message_id: msg.message_id };
    if (threadId) payload.message_thread_id = threadId;
    await shawTelegramCall(env, "copyMessage", payload);
    return;
  }

  const now = Date.now();
  const sourceChatId = msg.chat.id;
  const itemKey = SHAW_KV.mediaGroupItem(direction, sourceChatId, msg.media_group_id, msg.message_id);
  await env.PM.put(
    itemKey,
    JSON.stringify({ media, at: now, sourceChatId, sourceMessageId: msg.message_id, targetChatId, threadId }),
    { expirationTtl: SHAW_SETTINGS.mediaGroupTtlSec }
  );

  ctx.waitUntil(
    flushMediaGroupAfterDelay(env, direction, sourceChatId, msg.media_group_id, msg.message_id).catch((e) =>
      console.error("媒体组 flush 失败:", e?.message || e)
    )
  );
}

async function flushMediaGroupAfterDelay(env, direction, sourceChatId, groupId, myMessageId) {
  await sleep(SHAW_SETTINGS.mediaGroupFlushDelayMs);

  const prefix = SHAW_KV.mediaGroupPrefix(direction, sourceChatId, groupId);
  const names = [];
  let cursor;

  do {
    const page = await env.PM.list({ prefix, cursor });
    for (const { name } of page.keys) names.push(name);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  if (names.length === 0) return;

  // Telegram message_id 按数字排序；字符串排序会把 100 排到 99 前面。
  names.sort((a, b) => mediaMessageIdFromKey(a) - mediaMessageIdFromKey(b));
  // KV 最终一致：确认两次相邻快照一致后再发送，降低 flush 时漏掉刚写入图片的概率。
  let stable = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await sleep(250);
    const nextNames = [];
    let nextCursor;
    do {
      const page = await env.PM.list({ prefix, ...(nextCursor ? { cursor: nextCursor } : {}) });
      for (const { name } of page.keys) nextNames.push(name);
      nextCursor = page.list_complete ? undefined : page.cursor;
    } while (nextCursor);
    nextNames.sort((a, b) => mediaMessageIdFromKey(a) - mediaMessageIdFromKey(b));
    if (nextNames.length === names.length && nextNames.every((name, index) => name === names[index])) {
      stable = true;
      break;
    }
    names.splice(0, names.length, ...nextNames);
  }
  if (!stable) {
    console.warn("媒体组 KV 列表仍在变化，保留缓冲等待 TTL 清理:", prefix);
    return;
  }

  const lastKey = names[names.length - 1];

  // 只有「最后一张」对应的 flusher 才真正发送，其余直接退出。
  // 用 message_id 判定而不是时间戳，避免同一毫秒内并发写入的误判。
  if (!lastKey.endsWith(`:${myMessageId}`)) return;

  const values = await Promise.all(names.map((name) => env.PM.get(name, { type: "json" })));
  if (values.some((record) => !record)) {
    console.warn("媒体组 KV 记录尚未全部可见，保留缓冲键等待 TTL 清理:", prefix);
    return;
  }
  const records = names.map((key, index) => ({ key, record: values[index] }));
  if (records.length === 0) return;

  // Telegram media group 每次最多 10 项；单项使用 copyMessage，避免 sendMediaGroup 400。
  // 错误响应时保留缓冲键到 TTL，让后续人工/清理流程仍可恢复，不静默丢数据。
  for (let start = 0; start < records.length; start += SHAW_SETTINGS.mediaGroupMaxItems) {
    const batch = records.slice(start, start + SHAW_SETTINGS.mediaGroupMaxItems);
    const first = batch[0].record;
    let response;
    if (batch.length === 1) {
      response = await shawTelegramCall(env, "copyMessage", {
        chat_id: first.targetChatId,
        from_chat_id: first.sourceChatId,
        message_id: first.sourceMessageId,
        ...(first.threadId ? { message_thread_id: first.threadId } : {}),
      });
    } else {
      const captionIndex = records.findIndex(({ record }) => Boolean(record.media.caption));
      const albumCaption = captionIndex >= 0
        ? String(records[captionIndex].record.media.caption || "").slice(0, SHAW_SETTINGS.captionMaxLen)
        : "";
      const items = batch.map(({ record }, index) => ({
        type: record.media.type,
        media: record.media.media,
        // caption 放回原消息对应的媒体项；超过 10 项分批时只发一次。
        caption: start === 0 && start + index === captionIndex ? albumCaption : "",
      }));
      response = await shawTelegramCall(env, "sendMediaGroup", {
        chat_id: first.targetChatId,
        media: items,
        ...(first.threadId ? { message_thread_id: first.threadId } : {}),
      });
    }

    if (!response?.ok) {
      console.error("相册发送失败，保留 KV 缓冲至 TTL:", response?.description || "unknown");
      return;
    }

    // 每批成功后立即清除该批键；后续批次失败时可避免重发已经成功的部分。
    await Promise.all(batch.map(({ key }) => deleteKV(env, key)));
  }
}

function mediaMessageIdFromKey(key) {
  return Number(key.slice(key.lastIndexOf(":") + 1)) || 0;
}

function extractMedia(msg) {
  if (msg.photo?.length) {
    return { type: "photo", media: msg.photo[msg.photo.length - 1].file_id, caption: msg.caption || "" };
  }
  if (msg.video?.file_id) return { type: "video", media: msg.video.file_id, caption: msg.caption || "" };
  if (msg.document?.file_id) return { type: "document", media: msg.document.file_id, caption: msg.caption || "" };
  return null;
}

/* ============================== 15. 通用工具 ============================== */

async function shawTelegramCall(env, method, body) {
  const base = env.API_BASE || "https://api.telegram.org";
  try {
    const resp = await fetch(`${base}/bot${env.BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    try {
      return await resp.json();
    } catch {
      return { ok: false, description: `Non-JSON response: ${resp.status}` };
    }
  } catch (err) {
    // 注意：err.message 可能包含带 BOT_TOKEN 的完整 URL，日志与回传前统一脱敏
    console.error(`Telegram ${method} 请求异常:`, safeErrorSummary(err));
    return { ok: false, description: `network error on ${method}` };
  }
}

async function sendPrivate(env, chatId, text) {
  return shawTelegramCall(env, "sendMessage", { chat_id: chatId, text });
}

async function editMessage(env, chatId, messageId, text) {
  return shawTelegramCall(env, "editMessageText", { chat_id: chatId, message_id: messageId, text });
}

async function answerCallback(env, callbackQueryId, text, alert = false) {
  return shawTelegramCall(env, "answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    text,
    show_alert: alert === true,
  });
}

async function alertAdmin(env, html) {
  try {
    await shawTelegramCall(env, "sendMessage", {
      chat_id: Number(env.SUPERGROUP_ID),
      text: html,
      parse_mode: "HTML",
    });
  } catch (e) {
    console.error("管理员告警发送失败:", e?.message || e);
  }
}

async function deleteKV(env, key) {
  try {
    await env.PM.delete(key);
    return true;
  } catch (e) {
    console.error("KV 删除失败:", key, e?.message || e);
    return false;
  }
}

/**
 * BUG-7：统一命令解析。
 * 支持 /trust@MyBot 这类带用户名后缀的形式、支持任意多空格。
 * 原来的 text.startsWith("/uf") 连 /ufo 都会命中，text.startsWith("/trust ") 又不接受 /trust@bot。
 */
function parseCommand(text) {
  const raw = String(text || "").trim();
  if (!raw.startsWith("/")) return null;

  const tokens = raw.split(/\s+/);
  const cmd = tokens[0].slice(1).split("@")[0].toLowerCase();
  if (!cmd) return null;
  return { cmd, args: tokens.slice(1) };
}

function normalizeText(text) {
  return String(text || "")
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function compactForKeywordMatch(normalizedText) {
  return String(normalizedText || "").replace(/[\s\p{P}\p{S}]+/gu, "");
}

function simpleHash(text) {
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  return String(hash);
}

// BUG-6：验证码 nonce 改用 CSPRNG
function createNonce() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function shuffleArray(arr) {
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * 话题创建互斥。
 * P1-2：原实现最多 35 轮 × 180ms = 6.3 秒墙钟、最多约 105 次 KV 操作，
 * 而且 KV 最终一致，这个锁本来就不成立。
 * 现在只做 3 轮轻量守卫把重复创建压到很低，剩下的交给 Telegram 自身去重语义。
 */
async function withTopicCreateGuard(userId, env, work) {
  const key = SHAW_KV.topicCreateLock(userId);
  const { ttlSec, waitMs, maxRounds } = SHAW_SETTINGS.topicLock;
  const owner = createNonce();

  for (let i = 0; i < maxRounds; i += 1) {
    const now = Date.now();
    const lock = await env.PM.get(key, { type: "json" });

    if (!lock || Number(lock.expiresAt || 0) <= now) {
      await env.PM.put(key, JSON.stringify({ owner, expiresAt: now + ttlSec * 1000 }), {
        expirationTtl: ttlSec,
      });
      const confirmed = await env.PM.get(key, { type: "json" });
      if (confirmed?.owner === owner) {
        try {
          return await work();
        } finally {
          const again = await env.PM.get(key, { type: "json" });
          if (again?.owner === owner) await deleteKV(env, key);
        }
      }
    }
    await sleep(waitMs);
  }

  const fallback = await env.PM.get(SHAW_KV.topicByUser(userId), { type: "json" });
  if (fallback?.threadId) return fallback;
  throw new Error("话题创建繁忙，请稍后重试");
}

async function invalidateUserTopic(userId, topic, env) {
  const userKey = SHAW_KV.topicByUser(userId);
  const current = await env.PM.get(userKey, { type: "json" });
  // 只删除仍指向这条失效话题的映射，避免并发创建的新话题被误删。
  if (Number(current?.threadId) !== Number(topic?.threadId)) return false;
  await env.PM.delete(userKey);
  await env.PM.delete(SHAW_KV.userByThread(topic.threadId));
  return true;
}

async function resetUserVerification(userId, env) {
  const profile = await getUserProfile(userId, env);
  profile.verified = false;
  profile.verifiedAt = 0;
  profile.cooldownUntil = 0;
  profile.cooldownKey = "";
  await setUserProfile(userId, profile, env);
  await deleteKV(env, SHAW_KV.verifySession(userId));
}

async function getUserTopicIfExists(userId, env) {
  return (await env.PM.get(SHAW_KV.topicByUser(userId), { type: "json" })) || null;
}
