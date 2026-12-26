/**
 * 挂机、答题、签到类任务
 * 包含: claimHangUpRewards, batchAddHangUpTime, batchStudy, batchclubsign
 */
import { isInCurrentWeek } from "@/utils/base";
import { classifyBusinessError } from "@/utils/batch/errorClassifier";
import { fillHangUpTime, runWithDailyTaskLock } from "@/utils/dailyTaskState";

/**
 * 判断本周答题是否已完成（答满10题且开始时间在本周内）
 */
const isStudyCompletedThisWeek = (study) => {
  if (
    !study ||
    study.maxCorrectNum === undefined ||
    study.beginTime === undefined
  ) {
    return false;
  }
  return (
    Number(study.maxCorrectNum) >= 10 &&
    isInCurrentWeek(Number(study.beginTime) * 1000)
  );
};

/**
 * 创建挂机、答题、签到类任务执行器
 * @param {object} deps - 依赖项
 * @returns {object} 任务函数集合
 */
export function createTasksHangUp(deps) {
  const {
    selectedTokens,
    tokens,
    tokenStatus,
    isRunning,
    shouldStop,
    ensureConnection,
    releaseConnectionSlot,
    connectionQueue,
    batchSettings,
    tokenStore,
    addLog,
    message,
    currentRunningTokenId,
  } = deps;

  /**
   * Claim optional hang-up rewards and fill only server-confirmed empty help slots.
   * @param {boolean} claimReward Whether to claim accumulated hang-up rewards first.
   * @returns {Promise<void>} Resolves after selected accounts finish or stop.
   */
  const runHangUpTasks = async (claimReward) => {
    if (isRunning.value || selectedTokens.value.length === 0) return;
    isRunning.value = true;
    shouldStop.value = false;
    const label = claimReward ? "领取挂机并补加钟" : "一键加钟";
    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;
      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      if (!token) {
        tokenStatus.value[tokenId] = "failed";
        return;
      }
      try {
        await runWithDailyTaskLock(tokenId, async () => {
          let ownsSlot = false;
          const log = (text, type = "info") =>
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name}: ${text}`,
              type,
            });
          const check = () => {
            if (
              shouldStop.value ||
              tokenStore.getWebSocketStatus(tokenId) !== "connected"
            ) {
              const error = new Error(
                "任务已停止或连接已断开，等待重新读取服务器状态",
              );
              error.interrupted = true;
              throw error;
            }
          };
          try {
            log(`开始${label}`);
            await ensureConnection(tokenId, 2, (owned) => {
              ownsSlot = owned;
            });
            check();
            if (claimReward) {
              log("领取挂机奖励");
              await tokenStore.sendMessageWithPromise(
                tokenId,
                "system_claimhangupreward",
                {},
                5000,
              );
              check();
              await new Promise((resolve) => setTimeout(resolve, 500));
            }
            const result = await fillHangUpTime({
              tokenStore,
              tokenId,
              check,
              onLog: log,
            });
            tokenStatus.value[tokenId] = result.remaining
              ? "pending"
              : "completed";
            log(
              result.remaining ? `${label}仍有步骤待继续` : `${label}完成`,
              result.remaining ? "warning" : "success",
            );
          } finally {
            if (ownsSlot) {
              try {
                await tokenStore.closeWebSocketConnectionAsync(tokenId);
              } finally {
                releaseConnectionSlot();
              }
            }
            log(
              `连接清理结束 (队列: ${connectionQueue.active}/${batchSettings.maxActive})`,
            );
          }
        });
      } catch (error) {
        tokenStatus.value[tokenId] = error.interrupted ? "stopped" : "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} ${label}: ${error.message || "未知错误"}`,
          type: error.interrupted ? "warning" : "error",
        });
      }
    });
    try {
      await Promise.all(taskPromises);
    } finally {
      isRunning.value = false;
      currentRunningTokenId.value = null;
    }
    message.success(`批量${label}结束`);
  };

  /** Claim hang-up rewards, then refill the remaining help slots. */
  const claimHangUpRewards = () => runHangUpTasks(true);
  /** Refill help slots without claiming rewards or trusting local task progress. */
  const batchAddHangUpTime = () => runHangUpTasks(false);

  /**
   * 一键答题
   */
  const batchStudy = async () => {
    if (selectedTokens.value.length === 0) return;

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    // Preload questions
    const { preloadQuestions, getStudyServerPushes, getAnswerFeedback } =
      await import("@/utils/studyQuestionsFromJSON.js");
    addLog({
      time: new Date().toLocaleTimeString(),
      message: `正在加载题库...`,
      type: "info",
    });
    await preloadQuestions();

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";

      const token = tokens.value.find((t) => t.id === tokenId);

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始答题: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        // 本周已答满10题并领过奖励的账号直接跳过，不重复答题
        let beforeCorrect = null;
        try {
          const roleInfo = await tokenStore.sendMessageWithPromise(
            tokenId,
            "role_getroleinfo",
            {},
            8000,
          );
          if (isStudyCompletedThisWeek(roleInfo?.role?.study)) {
            tokenStatus.value[tokenId] = "completed";
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 本周已答满10题并领取奖励，跳过答题`,
              type: "success",
            });
            return;
          }
          if (roleInfo?.role?.study?.maxCorrectNum !== undefined) {
            beforeCorrect = Number(roleInfo.role.study.maxCorrectNum);
          }
        } catch (e) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 查询答题状态失败，继续正常答题流程`,
            type: "warning",
          });
        }

        // Reset local study status
        tokenStore.gameData.studyStatus = {
          isAnswering: false,
          questionCount: 0,
          answeredCount: 0,
          status: "",
          timestamp: null,
          baseCorrect: null,
          correctCount: null,
          wrongCount: null,
          source: "batch",
        };

        // Send start command
        let startResp;
        try {
          startResp = await tokenStore.sendMessageWithPromise(
            tokenId,
            "study_startgame",
            {},
            5000,
          );
        } catch (err) {
          // 3100080: 今日答题次数已用完（每天仅3次答题机会）
          if (err?.code === 3100080) {
            tokenStatus.value[tokenId] = "skipped";
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 今日答题机会已用完(每天3次)，明天再试`,
              type: "warning",
            });
            return;
          }
          throw err;
        }
        const totalQuestions = Array.isArray(startResp?.questionList)
          ? startResp.questionList.length
          : null;
        if (
          beforeCorrect === null &&
          startResp?.role?.study?.maxCorrectNum !== undefined
        ) {
          beforeCorrect = Number(startResp.role.study.maxCorrectNum);
        }

        // Wait for completion
        let maxWait = 90;
        let completed = false;
        let failedWithReason = false;
        let lastStatus = "";
        let progressTick = 0;

        while (maxWait > 0 && !shouldStop.value) {
          const status = tokenStore.gameData.studyStatus;

          if (status.status !== lastStatus) {
            lastStatus = status.status;
            if (status.status === "answering") {
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 开始答题...`,
                type: "info",
              });
            } else if (status.status === "claiming_rewards") {
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 领取奖励...`,
                type: "info",
              });
            }
          }

          if (status.status === "completed") {
            completed = true;
            break;
          }

          // study.ts 外层catch把异常落成failed：立即终止等待并带出原因，
          // 不再干等满90秒（此前异常被静默吞掉，状态楔死在answering）
          if (status.status === "failed") {
            failedWithReason = true;
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 答题循环异常终止: ${status.lastError || "未知错误"}`,
              type: "error",
            });
            break;
          }

          // 进度打点：每10秒报一次已答题数。answeredCount 只在 study.ts 答题循环里推进，
          // 卡0=循环没跑起来，推进慢=页面被后台节流，卡满=完成链路断了——
          // 超时日志要能区分这三种情况，否则90秒静默无从排查
          progressTick++;
          if (progressTick % 10 === 0 && status.status) {
            const answered = Number(status.answeredCount) || 0;
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 答题中(${90 - maxWait}s): 已答${answered}/${status.questionCount ?? "?"}题, 状态:${status.status}`,
              type: "info",
            });
          }

          await new Promise((r) => setTimeout(r, 1000));
          maxWait--;
        }

        if (completed) {
          tokenStatus.value[tokenId] = "completed";
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `=== ${token.name} 答题完成 ===`,
            type: "success",
          });

          // 题库未命中的题目（盲选了默认答案A）：列出来方便对照游戏补题库
          const missedQuestions =
            tokenStore.gameData?.studyStatus?.missedQuestions || [];

          // 结算本轮答对/答错题数（用各自账号的连接查询，避免共享状态串号）
          // maxCorrectNum 为本周最高答对数：仅当本轮刷新纪录(或首次作答)时能确定本轮答对数
          if (beforeCorrect !== null) {
            try {
              const afterInfo = await tokenStore.sendMessageWithPromise(
                tokenId,
                "role_getroleinfo",
                {},
                8000,
              );
              const after = Number(afterInfo?.role?.study?.maxCorrectNum);
              if (!Number.isNaN(after)) {
                const total = totalQuestions ?? 10;
                let correct = null;
                if (after > beforeCorrect) {
                  correct = Math.min(after, total);
                } else if (beforeCorrect === 0) {
                  correct = 0;
                }
                if (correct !== null) {
                  const wrong = Math.max(total - correct, 0);
                  addLog({
                    time: new Date().toLocaleTimeString(),
                    message: `${token.name} 答题结果: 共${total}题, 答对${correct}题, 答错${wrong}题 (本周最高答对${after}/10)`,
                    type: "success",
                  });
                  // 答错但题库全命中：题库里存的答案本身有错（或相似度兜底命中了答案不同的变体题）。
                  // 未命中的题走盲选会单独列 warning，这类"库内错答"只能靠这条提示发现，
                  // 因为 study_answer 逐题响应未读、协议对错字段未知，无法定位到具体哪题
                  if (wrong > 0 && missedQuestions.length === 0) {
                    addLog({
                      time: new Date().toLocaleTimeString(),
                      message: `${token.name} 本轮答错${wrong}题但题库全命中→题库中存在错误答案，需对照游戏逐题核对修正`,
                      type: "warning",
                    });
                  }
                } else {
                  addLog({
                    time: new Date().toLocaleTimeString(),
                    message: `${token.name} 本轮未超越本周最高答对${after}/10，无法统计本轮对错`,
                    type: "warning",
                  });
                }
              }
            } catch (e) {
              // 查询答题结果失败不影响任务结果
            }
          }

          if (missedQuestions.length > 0) {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 本轮${missedQuestions.length}题题库未命中(已盲选A): ${missedQuestions.join(" | ")}`,
              type: "warning",
            });
          }

          // 服务器 study 推送（被动抓包自 $any 兜底）+ 本轮提交台账：答错定位依据。
          // 推送字段结构未知，先原样输出跑一轮，确认字段后再精简为只列错题
          const pushes = getStudyServerPushes(tokenId);
          if (pushes.length > 0) {
            // 台账题号→题干/所选项，推送体里若带 questionId/id 则对照标注
            const ledger = new Map(
              getAnswerFeedback(tokenId).map((f) => [String(f.id), f]),
            );
            const detail = pushes
              .map((p) => {
                const qid = String(
                  p.body?.questionId ?? p.body?.id ?? p.body?.questionid ?? "",
                );
                const hit = ledger.get(qid);
                const q =
                  hit && qid && qid !== "undefined"
                    ? ` (第${hit.index}题「${hit.question}」选${hit.chose})`
                    : "";
                return `${p.cmd} ${JSON.stringify(p.body)}${q}`;
              })
              .join(" | ");
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} study推送: ${detail}`,
              type: "info",
            });
          } else {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 本轮未捕获到study相关推送(服务器不发逐题对错，答错只能靠总数差值定位)`,
              type: "info",
            });
          }
        } else {
          if (shouldStop.value) {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 已停止`,
              type: "warning",
            });
          } else if (failedWithReason) {
            // 原因已由"答题循环异常终止"行带出，只落状态不重复打超时行
            tokenStatus.value[tokenId] = "failed";
          } else {
            tokenStatus.value[tokenId] = "failed";
            const stuck = tokenStore.gameData.studyStatus;
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 答题超时或未开始 (轮询90s, 最后状态: 已答${Number(stuck?.answeredCount) || 0}/${stuck?.questionCount ?? "?"}题, status=${stuck?.status || "无"})`,
              type: "error",
            });
          }
        }
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `答题失败: ${error.message}`,
          type: "error",
        });
      } finally {
        await tokenStore.closeWebSocketConnectionAsync(tokenId);
        releaseConnectionSlot(tokenId);
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 连接已关闭  (队列: ${connectionQueue.active}/${batchSettings.maxActive})`,
          type: "info",
        });
      }
    });

    await Promise.all(taskPromises);

    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量答题结束");
  };

  /**
   * 一键俱乐部签到
   */
  const batchclubsign = async () => {
    if (selectedTokens.value.length === 0) return;
    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;
      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始一键俱乐部签到: ${token.name} ===`,
          type: "info",
        });
        await ensureConnection(tokenId);
        if (shouldStop.value) return;
        await tokenStore.sendMessageWithPromise(
          tokenId,
          "legion_signin",
          {},
          5000,
        );
        await new Promise((r) => setTimeout(r, 500));
        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== ${token.name} 俱乐部签到已完成 ===`,
          type: "success",
        });
      } catch (error) {
        console.error(error);
        // 2300190=今日已签到 等暂态属定时重跑常态，不算失败（对齐 errorClassifier 字典）
        const { code, level } = classifyBusinessError(error);
        if (level !== "error") {
          tokenStatus.value[tokenId] = "completed";
          addLog({
            time: new Date().toLocaleTimeString(),
            message:
              code === 2300190
                ? `${token.name} 俱乐部今日已签到过，跳过`
                : `${token.name} 俱乐部签到暂不可执行（${code}），下轮再试`,
            type: level,
          });
        } else {
          tokenStatus.value[tokenId] = "failed";
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 俱乐部签到失败: ${error.message || "未知错误"}`,
            type: "error",
          });
        }
      } finally {
        await tokenStore.closeWebSocketConnectionAsync(tokenId);
        releaseConnectionSlot(tokenId);
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 连接已关闭  (队列: ${connectionQueue.active}/${batchSettings.maxActive})`,
          type: "info",
        });
      }
    });

    await Promise.all(taskPromises);
    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量俱乐部签到结束");
  };

  const normalizeLegionPreview = (response, fallbackLegionId = 0) => {
    const raw =
      response?.legionData || response?.info || response?.legionInfo || null;
    if (!raw) return null;

    const members = raw.members || {};
    const memberCount =
      raw.memberCount ||
      raw.memNum ||
      raw.memberNum ||
      raw.num ||
      Object.keys(members).length ||
      0;

    return {
      id: Number(raw.id || raw.legionId || fallbackLegionId || 0),
      name: raw.name || raw.legionName || "未知俱乐部",
      logo: raw.logo || raw.icon || raw.headImg || raw.badge || "",
      level: Number(raw.level || raw.lv || 0),
      memberCount: Number(memberCount || 0),
      chairmanName:
        raw.chairmanName ||
        raw.leaderName ||
        raw.masterName ||
        raw.ownerName ||
        "",
      notice: raw.notice || raw.declaration || raw.announcement || "",
      raw,
    };
  };

  const extractRoleLegionId = (roleInfo) => {
    const role =
      roleInfo?.role || roleInfo?.roleInfo?.role || roleInfo?.roleInfo || {};
    const legionId =
      role.legionId ??
      role.legionID ??
      role.clubId ??
      role.clubID ??
      role.guildId ??
      role.guildID ??
      0;
    return Number(legionId || 0);
  };

  const queryLegionById = async (tokenId, legionId) => {
    const normalizedLegionId = Number(legionId);
    if (!normalizedLegionId) {
      throw new Error("俱乐部ID无效");
    }

    const response = await tokenStore.sendMessageWithPromise(
      tokenId,
      "legion_getinfobyid",
      { legionId: normalizedLegionId },
      5000,
    );

    const preview = normalizeLegionPreview(response, normalizedLegionId);
    if (!preview?.id) {
      throw new Error("未查询到俱乐部信息");
    }

    return preview;
  };

  /**
   * 批量申请俱乐部
   * @param {number|string} legionId - 目标俱乐部ID
   */
  const batchApplyLegion = async (legionId) => {
    const targetLegionId = Number(legionId);

    if (selectedTokens.value.length === 0) {
      message.warning("请先选择账号");
      return;
    }

    if (!targetLegionId) {
      message.warning("请先输入目标俱乐部ID");
      return;
    }

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始申请俱乐部: ${token.name} -> ${targetLegionId} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        const targetLegion = await queryLegionById(tokenId, targetLegionId);
        const roleInfo = await tokenStore.sendMessageWithPromise(
          tokenId,
          "role_getroleinfo",
          {},
          5000,
        );

        const currentLegionId = extractRoleLegionId(roleInfo);
        if (currentLegionId > 0) {
          if (currentLegionId === targetLegionId) {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `=== ${token.name} 已在目标俱乐部 [${targetLegion.name}] 中，跳过 ===`,
              type: "warning",
            });
          } else {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `=== ${token.name} 当前已加入其他俱乐部 (${currentLegionId})，跳过 ===`,
              type: "warning",
            });
          }
          tokenStatus.value[tokenId] = "completed";
          return;
        }

        await tokenStore.sendMessageWithPromise(
          tokenId,
          "legion_applyjoin",
          { legionId: targetLegionId },
          5000,
        );

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== ${token.name} 已向 [${targetLegion.name}] 发起申请 ===`,
          type: "success",
        });
        tokenStatus.value[tokenId] = "completed";
      } catch (error) {
        console.error(error);
        const errorMessage = error?.message || "未知错误";

        if (
          errorMessage.includes("已加入") ||
          errorMessage.includes("已经加入") ||
          errorMessage.includes("当前已加入") ||
          errorMessage.includes("已申请")
        ) {
          tokenStatus.value[tokenId] = "completed";
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `=== ${token.name} 已加入/已申请该俱乐部，跳过申请 ===`,
            type: "warning",
          });
        } else {
          // 200020/1300040 等暂态（重复申请被拒等）降级，200330 无效ID保持红
          const { code, level } = classifyBusinessError(error);
          if (level !== "error") {
            tokenStatus.value[tokenId] = "completed";
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 暂不可申请该俱乐部（${code}），下轮再试`,
              type: level,
            });
          } else {
            tokenStatus.value[tokenId] = "failed";
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 申请俱乐部失败: ${errorMessage}`,
              type: "error",
            });
          }
        }
      } finally {
        await tokenStore.closeWebSocketConnectionAsync(tokenId);
        releaseConnectionSlot(tokenId);
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 连接已关闭`,
          type: "info",
        });
      }
    });

    await Promise.all(taskPromises);
    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量申请俱乐部结束");
  };

  /**
   * 月赛助威
   * @param {number} legionId - 俱乐部ID
   * @param {number} guessCoin - 竞猜币数量
   * @param {number} closesAt - 本场助威截止时间（毫秒）
   */
  const batchWarGuessCheer = async (legionId, guessCoin, closesAt) => {
    if (selectedTokens.value.length === 0) {
      message.warning("请先选择账号");
      return;
    }
    if (!legionId) {
      message.warning("请选择要助威的俱乐部");
      return;
    }

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;
      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始助威: ${token.name} ===`,
          type: "info",
        });
        await ensureConnection(tokenId);

        // 尝试领取拍手器
        try {
          const rewardRes = await tokenStore.sendMessageWithPromise(
            tokenId,
            "warguess_getguesscoinreward",
            {},
            3000, // 短超时，因为这不是关键步骤
          );
          if (rewardRes && rewardRes.reward) {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `=== ${token.name} 领取拍手器成功 ===`,
              type: "success",
            });
          }
        } catch (e) {
          // 忽略领取失败
          // console.warn("领取拍手器失败", e);
        }

        // 获取助威数据以判断次数
        const rankRes = await tokenStore.sendMessageWithPromise(
          tokenId,
          "warguess_getrank",
          { bfId: "" },
          5000,
        );

        let totalGuessNum = 0;
        if (rankRes && rankRes.list) {
          let list = [];
          if (Array.isArray(rankRes.list)) {
            list = rankRes.list;
          } else {
            list = Object.values(rankRes.list);
          }
          totalGuessNum = list.reduce(
            (sum, item) => sum + (item.guessNum || 0),
            0,
          );
        }

        if (totalGuessNum === 20) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `=== ${token.name} 助威次数已满 (${totalGuessNum}/20)，跳过 ===`,
            type: "warning",
          });
          tokenStatus.value[tokenId] = "completed";
          return;
        }

        let coinToUse = Number(guessCoin);
        const remaining = 20 - totalGuessNum;

        if (coinToUse > remaining) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `=== ${token.name} 剩余助威次数不足，调整为 ${remaining} 次 (原计划: ${coinToUse}) ===`,
            type: "info",
          });
          coinToUse = remaining;
        }

        if (coinToUse <= 0) {
          tokenStatus.value[tokenId] = "completed";
          return;
        }

        // 排队、连接或查询助威次数期间可能已经截止。
        if (!Number.isFinite(closesAt) || Date.now() >= closesAt) {
          tokenStatus.value[tokenId] = "failed";
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 月赛助威已截止，跳过提交`,
            type: "warning",
          });
          return;
        }
        const result = await tokenStore.sendMessageWithPromise(
          tokenId,
          "warguess_startguess",
          { guessCoin: coinToUse, legionId },
          5000,
        );

        if (result && result.guessLegion) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `=== ${token.name} 助威成功 (当前次数: ${result.guessLegion.guessNum}/20) ===`,
            type: "success",
          });
          tokenStatus.value[tokenId] = "completed";
        } else {
          // 回包缺 guessLegion 多为响应形态变化而非真实失败，降 warning 便于观察
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `=== ${token.name} 助威回包异常（无 guessLegion 字段），请检查日志 ===`,
            type: "warning",
          });
          tokenStatus.value[tokenId] = "completed";
        }
      } catch (error) {
        console.error(error);

        // Handle specific error: 400000 - Item does not exist (feature locked)
        if (
          error.code === 400000 ||
          (error.message && error.message.includes("400000"))
        ) {
          tokenStatus.value[tokenId] = "completed"; // Mark as completed (skipped)
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `=== ${token.name} 助威失败: 未解锁该功能===`,
            type: "warning",
          });
        } else {
          // 2100010=活动未开放 / 4800080=不在竞猜阶段 / 7900023=次数上限 均属定时重跑常态
          const { code, level } = classifyBusinessError(error);
          if (level !== "error") {
            tokenStatus.value[tokenId] = "completed";
            addLog({
              time: new Date().toLocaleTimeString(),
              message:
                code === 7900023
                  ? `${token.name} 助威次数已达上限（${code}），跳过`
                  : `${token.name} 月赛竞猜未开放或不在竞猜阶段（${code}），跳过`,
              type: level,
            });
          } else {
            tokenStatus.value[tokenId] = "failed";
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 助威失败: ${error.message || "未知错误"}`,
              type: "error",
            });
          }
        }
      } finally {
        await tokenStore.closeWebSocketConnectionAsync(tokenId);
        releaseConnectionSlot(tokenId);
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 连接已关闭`,
          type: "info",
        });
      }
    });

    await Promise.all(taskPromises);
    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量助威结束");
  };

  return {
    claimHangUpRewards,
    batchAddHangUpTime,
    batchStudy,
    batchclubsign,
    batchApplyLegion,
    batchWarGuessCheer,
    queryLegionById,
  };
}
