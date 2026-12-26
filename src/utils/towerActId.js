const FRIDAY_DAY = 5;
const DAYS_PER_WEEK = 7;

const getCycleFriday = (date) => {
  const cycleDate = new Date(date);
  const diff =
    (cycleDate.getDay() - FRIDAY_DAY + DAYS_PER_WEEK) % DAYS_PER_WEEK;

  cycleDate.setHours(0, 0, 0, 0);
  cycleDate.setDate(cycleDate.getDate() - diff);

  return cycleDate;
};

const formatYYMMDD = (date) => {
  const year = String(date.getFullYear()).slice(-2);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");

  return `${year}${month}${day}`;
};

// 玄武赐福活动ID前缀（当天日期 YYMMDD，如 "260919"）
export const getXuanwuActBase = (date = new Date()) => formatYYMMDD(date);

// 换皮闯关活动ID前缀 = 本周期周五日期（活动随周五开启，如 "261016"）
export const getTowerActBase = (date = new Date()) =>
  formatYYMMDD(getCycleFriday(date));

// 活动ID后缀是期数，随开期递增，无法本地推导 —— 只能向服务器探测

/**
 * 从 towers_getinfo 响应中提取有效数据（必须同时含 actId 与 levelRewardMap）
 */
export const extractTowerData = (res) => {
  if (!res || typeof res !== "object") return null;

  const data =
    res.actId != null
      ? res
      : res.towerData && res.towerData.actId != null
        ? res.towerData
        : null;

  if (
    !data ||
    !data.levelRewardMap ||
    typeof data.levelRewardMap !== "object"
  ) {
    return null;
  }
  return data;
};

// 汇总一轮探测失败的代表性原因（取出现最多的错误码）：
// 200160=活动未解锁/未初始化、400340/200400=限频、超时=网络或频控挂起——
// 全部吞掉会让「未探测到进行中的换皮闯关活动」无从定位
const summarizeProbeErrors = (errors) => {
  const errKey = (err) => {
    if (err?.code != null) return String(err.code);
    const matched = /服务器错误: (\d+)/.exec(err?.message || "");
    if (matched) return matched[1];
    if (err?.message?.startsWith("请求超时")) return "超时";
    return "未知";
  };
  const tally = new Map();
  for (const err of errors) {
    const key = errKey(err);
    tally.set(key, (tally.get(key) || 0) + 1);
  }
  let best = null;
  for (const [code, count] of tally) {
    if (!best || count > best.count) best = { code, count };
  }
  return best ? `${best.code}×${best.count}/${errors.length}` : "无错误详情";
};

const probeTowerActId = async (send, prefixes, suffixes, timeout, onFail) => {
  const attempts = [];
  for (const prefix of prefixes) {
    for (const suffix of suffixes) {
      attempts.push(
        (async () => {
          const res = await send(
            "towers_getinfo",
            { actId: Number(`${prefix}${suffix}`) },
            timeout,
          );
          const data = extractTowerData(res);
          if (!data) throw new Error(`活动 ${prefix}${suffix} 数据无效`);
          return data;
        })(),
      );
    }
  }

  try {
    // 无效 actId 会 reject（服务端报错或超时），取首个有效响应
    return await Promise.any(attempts);
  } catch (aggregate) {
    onFail?.(summarizeProbeErrors(aggregate?.errors || []));
    return null;
  }
};

/**
 * 自动解析当前换皮闯关活动ID：并行探测本周期（失败再退上周）周五前缀 × 后缀1-9，
 * 返回首个有效响应（其 actId 为服务器认定的真实活动ID）
 * @param {(cmd: string, params: object, timeout?: number) => Promise<any>} send
 * @param {{timeout?: number, onProbeFail?: (diag: string) => void}} [options]
 *   onProbeFail: 全部探测失败时回调，携带主因错误码汇总（如 "200160×18/18"）
 * @returns {Promise<object|null>} towers 数据（含真实 actId），全部探测失败返回 null
 */
export const resolveTowerActId = async (
  send,
  { timeout = 2500, onProbeFail } = {},
) => {
  const thisWeek = getTowerActBase();
  const lastFriday = getCycleFriday(new Date());
  lastFriday.setDate(lastFriday.getDate() - 7);
  const lastWeek = formatYYMMDD(lastFriday);
  const suffixes = [1, 2, 3, 4, 5, 6, 7, 8, 9];

  let lastDiag = null;
  const probe = async (prefix) =>
    probeTowerActId(send, [prefix], suffixes, timeout, (diag) => {
      lastDiag = diag;
    });

  const current = await probe(thisWeek);
  if (current) return current;

  const previous = await probe(lastWeek);
  if (previous) return previous;

  onProbeFail?.(lastDiag);
  return null;
};
