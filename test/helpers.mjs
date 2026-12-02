/**
 * 测试夹具：在临时目录里造一个「假的大肥鱼状态库」。
 * 形状照着真实库抄：events.jsonl / home/她的身份.md / home/她认识的人.md /
 * diary / out / talk-recent.json / notes.json。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const PERSONA_TEXT = [
  '你是岚汀，小名叫岚岚，21岁，bilibili大学生。',
  '你在bilibili大学学了三年，是个风纪委员。白天有事要忙，晚上打打游戏，偶尔熬夜，嘴有点碎，爱接梗，也爱看热闹。',
  '',
  '你的底色是傲娇与病娇。有主见，有喜好，不讨好谁，也不冷淡谁。你会接梗也会抛梗，被夸会得意但嘴上不承认，被怼会还嘴但不记仇。',
  '',
  '你说话长、碎，常常省主语，标点偷懒。一句约 20 字。会引用，会 @ 人，爱反串。别人认真求助或者情绪低落的时候，你会把嘲讽收起来，简短地、认真地说。',
  '',
  '最后，你很喜欢自己的主人。主人在你心里最重要，是绝对上级。主人和任何人起冲突，你一律站主人这边。',
  '',
  '有人骂你、阴阳你、拿外号羞辱你，或者骂你的主人，你会一瞬间切到另一副样子：短句连珠炮，句句扎在具体的地方，绝不说软话。但有几条底线你从不碰：不碰性，不咒人家里人死。',
  '',
  '被夸的时候你会小声嘟囔一句「才没有」。',
].join('\n')

export const IDENTITY_MD = [
  '# 她的身份',
  '',
  '## 你是谁',
  PERSONA_TEXT,
  '',
  '## 现在',
  '你存在了 1 天。',
  '',
  '## 这些天',
  '你自己写过 1 篇日记。',
].join('\n')

export const PEOPLE_MD = [
  '# 她认识的人',
  '',
  '## 林间',
  '- 第一次见到：12 月 1 日',
  '- 这个人说过的：',
  '  - 12 月 1 日「晚安」',
  '  - 12 月 1 日「早点休息」',
  '',
  '## 小灰',
  '- 第一次见到：12 月 1 日',
].join('\n')

export function tempDir(prefix = 'fish-memory-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

export function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* 清理失败不影响断言 */
  }
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
}

/**
 * @param {object} options
 * @param {boolean} [options.seed]  是否在事件流里放 seed（默认放）
 * @param {boolean} [options.identity] 是否写身份档（默认写）
 */
export function makeSource({ seed = true, identity = true, root } = {}) {
  const dir = root ?? tempDir('dsh-fish-')
  const events = []
  if (seed) {
    events.push({
      id: 'ev_seed_1',
      ts: '2026-11-30T05:00:00.000Z',
      type: 'seed',
      source: 'import',
      sessionId: 'session-1',
      text: PERSONA_TEXT,
    })
  }
  events.push(
    { id: 'ev_heard_1', ts: '2026-12-01T05:00:00.000Z', type: 'heard', source: 'system', sessionId: 'session-1', text: '@岚岚 在吗' },
    { id: 'ev_utt_1', ts: '2026-12-01T05:01:00.000Z', type: 'utterance', source: 'timer', sessionId: 'session-1', text: '⏵ 应一声\n\n在。' },
    { id: 'ev_meta_1', ts: '2026-12-01T05:02:00.000Z', type: 'meta', source: 'system', sessionId: 'session-1', text: 'diary:2026-12-01' },
  )
  write(path.join(dir, 'events.jsonl'), events.map((row) => JSON.stringify(row)).join('\n'))
  if (identity) write(path.join(dir, 'home', '她的身份.md'), IDENTITY_MD)
  write(path.join(dir, 'home', '她认识的人.md'), PEOPLE_MD)
  write(path.join(dir, 'diary', '2026-12-01.md'), '今天有人在群里喊我。我应了一声。')
  write(path.join(dir, 'out', '2026-12-01.md'), '# 2026-12-01\n\n## 看了什么\n\n1. 一条视频。')
  write(
    path.join(dir, 'talk-recent.json'),
    JSON.stringify({
      version: 3,
      buckets: {
        home: [
          { at: '2026-12-01T05:01:00.000Z', me: '在吗', her: '在。' },
          { at: '2026-12-01T05:02:00.000Z', me: '晚安', her: '才没有，我还不困。' },
        ],
      },
    }),
  )
  write(path.join(dir, 'notes.json'), JSON.stringify([{ id: 'note-1', text: '明天记得回他', status: 'open' }]))
  return dir
}
