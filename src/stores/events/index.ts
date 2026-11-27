import type { XyzwWebSocketClient } from "@/utils/xyzwWebSocket";
import { EventEmitter } from "event-emitter3";
import { gameLogger } from "@/utils/logger";
import { recordStudyServerPush } from "@/utils/studyQuestionsFromJSON";

import { AckPlugin } from "./ack.ts";
import { ChatPlugin } from "./chat.ts";
import { HangupPlugin } from "./hangup.ts";
import { LegionPlugin } from "./legion.ts";
import { RolePlugin } from "./role.ts";
import { StudyPlugin } from "./study.ts";
import { TeamPlugin } from "./team.ts";
import { TowerPlugin } from "./tower.ts";

export const $emit = new EventEmitter();
export const events: Set<string> = new Set<string>();
// 答题循环自身处理的 study 事件（其余 study_* 推送视为逐题应答/领奖回包，被动记录）
const STUDY_HANDLED_CMDS = new Set([
  "study",
  "studyresp",
  "study_startgame",
  "study_startgameresp",
]);
$emit.on("$any", (cmd: string, data: XyzwSession) => {
  // study 相关的未处理推送被动抓包：答题提交台账在 studyQuestionsFromJSON 按
  // tokenId 分桶，结算时由批量任务对照打印，用于定位答错的题（旁观记录，零等待）
  if (
    typeof cmd === "string" &&
    cmd.startsWith("study") &&
    !STUDY_HANDLED_CMDS.has(cmd)
  ) {
    recordStudyServerPush(data.tokenId, cmd, data.body);
  }
  gameLogger.warn(`收到未处理事件: ${cmd} TokenID: ${data.tokenId}`, data);
});

export const onSome = (event: string[], listener: (...args: any[]) => void) => {
  event.map((e) => events.add(e));
  event.forEach((evt) => {
    $emit.on(evt, listener);
  });
};

export const emitPlus = (
  event: string | symbol,
  ...args: Array<any>
): boolean => {
  // 先触发具体事件，然后触发$any事件
  const result = $emit.emit(event, ...args);
  if (!events.has(event as string)) {
    $emit.emit("$any", event, ...args);
  }
  return result;
};

export interface XyzwSession {
  id: string;
  tokenId: string;
  cmd: string;
  token: any;
  body: any;
  client: XyzwWebSocketClient | null;
  gameData: any;
}

export interface EVM {
  onSome: (event: string[], listener: (...args: any[]) => void) => void;
  emitPlus: (event: string | symbol, ...args: Array<any>) => boolean;
  $emit: EventEmitter;
}

const evmInst: EVM = {
  onSome,
  emitPlus,
  $emit,
};

AckPlugin(evmInst);

RolePlugin(evmInst);

TeamPlugin(evmInst);

StudyPlugin(evmInst);

TowerPlugin(evmInst);

LegionPlugin(evmInst);

ChatPlugin(evmInst);

HangupPlugin(evmInst);
