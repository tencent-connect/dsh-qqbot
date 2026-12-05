/**
 * 连接详情的展示规则（纯函数）。
 *
 * 状态词与补充信息分开输出：状态词进 live region，只在状态变化时播报；
 * 补充信息（次数、原因、延迟）随轮询刷新，不进 live region。
 */
import type { BotConnectionInfo, BotConnectionState } from '../shared/bind-protocol.ts';

export type ConnectionTone = 'connected' | 'connecting' | 'disconnected';

export interface ConnectionDisplay {
  /** 状态词：在线 / 连接中 / 重连中 / 离线 */
  word: string;
  /** 跟在状态词后的补充信息；没有时为空串 */
  detail: string;
  /** 配色与动画档位 */
  tone: ConnectionTone;
  /** 完整文案（悬停提示与无障碍名称） */
  label: string;
  /** 凭据已失效：设置页给出「解绑并重新扫码」入口 */
  rebind: boolean;
}

const KNOWN_STATES: ReadonlySet<string> = new Set<BotConnectionState>(['connecting', 'resuming', 'connected', 'disconnected']);

/**
 * 把连接详情转成展示文案。没有详情、形态不符（热重载窗口里的旧协议 / 未知状态）时不展示。
 *
 * @param networkOffline 浏览器报告本机断网。SDK 要等心跳超时才会离开「在线」，这段时间
 *   直接按断网展示；终态（离线）有更具体的原因，不被覆盖。
 */
export function connectionDisplay(
  info: BotConnectionInfo | undefined,
  networkOffline = false,
): ConnectionDisplay | undefined {
  if (info === undefined || info === null || typeof info !== 'object' || !KNOWN_STATES.has(info.state)) return undefined;
  if (networkOffline && info.state !== 'disconnected') {
    return { word: '网络已断开', detail: '', tone: 'connecting', label: '网络已断开，恢复后自动重连', rebind: false };
  }
  // 次数只在是正整数时展示
  const attempts = Number.isInteger(info.attempts) && (info.attempts as number) > 0 ? (info.attempts as number) : 0;
  const ping = Number.isFinite(info.ping) ? info.ping : undefined;
  const reason = typeof info.reason === 'string' && info.reason !== '' ? info.reason : undefined;
  let word: string;
  let tone: ConnectionTone;
  let parts: Array<string | undefined>;
  switch (info.state) {
    case 'connected':
      word = '在线';
      tone = 'connected';
      parts = [ping === undefined ? undefined : `${ping}ms`];
      break;
    case 'connecting':
    case 'resuming': {
      // 首次连接与自动重连在 SDK 里都是 connecting，靠「是否重连过」区分
      const reconnecting = info.state === 'resuming' || attempts > 0;
      word = reconnecting ? '重连中' : '连接中';
      tone = 'connecting';
      parts = reconnecting ? [`第 ${Math.max(1, attempts)} 次重连`, reason] : [reason];
      break;
    }
    default:
      word = '离线';
      tone = 'disconnected';
      parts = [attempts > 0 ? `重连 ${attempts} 次未成功` : undefined, reason];
  }
  const detail = parts.filter((part): part is string => part !== undefined && part !== '').join('，');
  return { word, detail, tone, label: detail === '' ? word : `${word}（${detail}）`, rebind: info.action === 'rebind' };
}
