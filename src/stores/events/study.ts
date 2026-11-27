import type { EVM, XyzwSession } from ".";
import { isInCurrentWeek, sleep } from "@/utils/base";
import { gameLogger } from "@/utils/logger";
import {
  beginQuestionRun,
  findAnswer,
  getRunMissedQuestions,
  recordAnswerFeedback,
  recordStudyServerPush,
} from "@/utils/studyQuestionsFromJSON";

export const StudyPlugin = ({ onSome, $emit }: EVM) => {
  onSome(
    ["study", "studyresp", "study_startgame", "study_startgameresp"],
    async (data: XyzwSession) => {
      gameLogger.verbose(`收到学习答题事件: ${data.tokenId}`, data);
      // tokenId 必须解构：beginQuestionRun/findAnswer/台账/推送记录都按账号分桶
      // （25489e2曾漏解构导致ReferenceError楔死整轮答题，13:32线上实锤）
      const { body, gameData, client, tokenId } = data;
      if (!body) {
        return;
      }

      gameLogger.info("开始处理学习答题响应");
      // 获取题目列表和学习ID
      const questionList = body.questionList;
      const studyId = body.role?.study?.id;

      if (!questionList || !Array.isArray(questionList)) {
        gameLogger.error("未找到题目列表");
        return;
      }

      // 服务器未下发题目：本周已答满10题并领过奖励，无需重复答题
      if (questionList.length === 0) {
        gameLogger.info(
          "服务器未返回题目，本周已答完并领过奖励，跳过答题和领奖",
        );
        gameData.value.studyStatus = {
          ...gameData.value.studyStatus,
          isAnswering: false,
          questionCount: 0,
          answeredCount: 0,
          status: "completed",
          timestamp: Date.now(),
          thisWeek: true,
          isCompleted: true,
        };
        // 稍作停留让批量任务轮询到完成状态，再复位
        await sleep(1500);
        gameData.value.studyStatus = {
          isAnswering: false,
          questionCount: 0,
          answeredCount: 0,
          status: "",
          timestamp: null,
          baseCorrect: null,
          correctCount: null,
          wrongCount: null,
        };
        return;
      }

      if (!studyId) {
        gameLogger.error("未找到学习ID");
        return;
      }
      gameLogger.info(`找到 ${questionList.length} 道题目，学习ID: ${studyId}`);
      // 更新答题状态（baseCorrect: 本轮开始时的本周累计答对数，用于结算答对/答错题数）
      gameData.value.studyStatus = {
        isAnswering: true,
        questionCount: questionList.length,
        answeredCount: 0,
        status: "answering",
        timestamp: Date.now(),
        baseCorrect: Number(body.role?.study?.maxCorrectNum ?? 0),
        correctCount: null,
        wrongCount: null,
      };
      try {
        // 开始新一轮答题：清空本轮题库未命中记录，答完后写入 studyStatus 供 UI 展示
        beginQuestionRun(tokenId);
        // 遍历题目并回答
        for (let i = 0; i < questionList.length; i++) {
          const question = questionList[i];
          // 形状防御：题干字段若变更（11-21迁移包后服务端数据结构未重新抓包确认）
          // 也绝不能让整轮楔死在answering——解析不出就记下原始结构、盲选A把轮走完。
          // （13:32实锢单一真凶是tokenId未解构，此处仍是同类"异常静默吞掉"的隐患点）
          const questionText =
            typeof question === "string"
              ? question
              : String(
                  question?.question ??
                    question?.title ??
                    question?.content ??
                    "",
                );
          const questionId = question?.id;
          if (!questionText) {
            gameLogger.error(
              `题目${i + 1}无法解析出题干, 原始结构: ${JSON.stringify(question)}`,
            );
            // 塞进study推送记录桶，结算时UI日志可见，便于按真实字段修解析
            recordStudyServerPush(tokenId, "question_parse_failed", question);
          }

          gameLogger.debug(
            `题目 ${i + 1}: ${questionText.substring(0, 20)}...`,
          );

          // 查找答案（异步）
          let answer = await findAnswer(questionText, tokenId);

          if (answer === null) {
            answer = 1;
            gameLogger.debug(
              `题库未命中，使用默认答案: ${answer}，题目: ${questionText}`,
            );
          } else {
            gameLogger.debug(`找到答案: ${answer}`);
          }

          // 发送答案：发完就忘，不在循环里 await 逐题回包（等回包会让定时调度在
          // 后台窗口多挂一个超时定时器，且答案死活拿不到）。逐题对错改由
          // events/index.ts 的 $any 兜底被动记录（recordStudyServerPush），零新增等待
          try {
            client?.send("study_answer", {
              id: studyId,
              option: [answer],
              questionId: [questionId],
            });
          } catch (error) {
            gameLogger.error(`提交答案失败 (题目 ${i + 1}):`, error);
          }
          // 记录本轮提交台账（题号→题干/所选项），供结算日志与服务器推送对照
          recordAnswerFeedback(tokenId, {
            index: i + 1,
            id: questionId,
            question: questionText,
            chose: answer,
          });
          gameLogger.verbose(`已提交题目 ${i + 1} 的答案: ${answer}`);

          // 更新已回答题目数量
          gameData.value.studyStatus.answeredCount = i + 1;

          // 添加短暂延迟，避免请求过快
          if (i < questionList.length - 1) {
            await sleep(300);
          }
        }
        // 本轮题库未命中（已盲选默认答案）的题目列表，供批量任务日志展示、方便补题库
        gameData.value.studyStatus.missedQuestions =
          getRunMissedQuestions(tokenId);
        // 延迟1500ms后领取奖励
        await sleep(1500);
        $emit.emit("I-study-week-forward", data);
      } catch (error) {
        gameLogger.error("处理学习答题响应失败:", error);
        // 失败显式落状态：轮询立即感知并带出原因，而不是把共享状态楔死在
        // answering让批量任务干等90秒（13:16线上实测的死法）
        const errAny = error as Error;
        gameData.value.studyStatus = {
          ...gameData.value.studyStatus,
          status: "failed",
          lastError: String(errAny?.message ?? error),
          timestamp: Date.now(),
        };
      }
    },
  );
  //
  onSome(["I-study"], (data: XyzwSession) => {
    const { body, gameData } = data;
    const maxCorrectNum = body.role.study.maxCorrectNum;
    const beginTime = body.role.study.beginTime;
    const isStudyCompleted =
      maxCorrectNum >= 10 && isInCurrentWeek(beginTime * 1000);

    // 更新答题完成状态
    if (!gameData.value.studyStatus) {
      gameData.value.studyStatus = {};
    }
    gameData.value.studyStatus.thisWeek = isStudyCompleted;
    gameData.value.studyStatus.isCompleted = isStudyCompleted;
    gameData.value.studyStatus.maxCorrectNum = maxCorrectNum;

    gameLogger.info(
      `答题状态更新: maxCorrectNum=${maxCorrectNum}, 完成状态=${isStudyCompleted}`,
    );
  });
  //
  onSome(["I-study-week-forward"], async (data: XyzwSession) => {
    gameLogger.info("开始领取答题奖励");
    const { gameData, client } = data;
    // 更新状态为正在领取奖励
    gameData.value.studyStatus.status = "claiming_rewards";
    // 领取所有等级的奖励 (1-10)
    for (let rewardId = 1; rewardId <= 10; rewardId++) {
      try {
        client?.send("study_claimreward", {
          rewardId,
        });
        await new Promise((resolve) => setTimeout(resolve, 200));
        gameLogger.verbose(`已发送奖励领取请求: rewardId=${rewardId}`);
      } catch (error) {
        gameLogger.error(`发送奖励领取请求失败 (rewardId=${rewardId}):`, error);
      }
    }

    gameLogger.info("一键答题完成！已尝试领取所有奖励");

    // 结算答题结果：maxCorrectNum 为本周最高答对数，与开始时对比得出本轮对错
    try {
      const res: any = await client?.sendWithPromise(
        "role_getroleinfo",
        {},
        8000,
      );
      const after = Number(res?.role?.study?.maxCorrectNum);
      const base = Number(gameData.value.studyStatus.baseCorrect ?? 0);
      const total = Number(gameData.value.studyStatus.questionCount ?? 0);
      if (!Number.isNaN(after)) {
        // 仅当本轮刷新纪录(或首次作答)时能确定本轮答对数
        let correct: number | null = null;
        if (after > base) {
          correct = Math.min(after, total > 0 ? total : after);
        } else if (base === 0) {
          correct = 0;
        }
        if (correct !== null) {
          const wrong = Math.max(total - correct, 0);
          gameData.value.studyStatus.correctCount = correct;
          gameData.value.studyStatus.wrongCount = wrong;
          gameLogger.info(
            `答题结果: 共${total}题, 答对${correct}题, 答错${wrong}题 (本周最高答对${after}/10)`,
          );
        } else {
          gameLogger.info(
            `本轮未超越本周最高答对${after}/10，无法统计本轮对错`,
          );
        }
      }
    } catch (error) {
      gameLogger.warn("查询答题结果失败:", error);
    }

    // 更新状态为完成
    gameData.value.studyStatus.status = "completed";

    // 3秒后重置状态
    await new Promise((resolve) => setTimeout(resolve, 1000));
    gameData.value.studyStatus = {
      isAnswering: false,
      questionCount: 0,
      answeredCount: 0,
      status: "",
      timestamp: null,
      baseCorrect: null,
      correctCount: null,
      wrongCount: null,
      source: null,
    };

    // 1秒后更新游戏数据
    try {
      // client?.send('role_getroleinfo', {})
      client?.debounceSend("role_getroleinfo", {});
      gameLogger.debug("已请求更新角色信息");
    } catch (error) {
      gameLogger.error("请求角色信息更新失败:", error);
    }
  });
};
