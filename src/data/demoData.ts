import type { Language } from '../i18n'
import type { Milestone } from '../types'
import { daysInMonth, parseYmd, shiftDate, todayYmd, ymd } from '../utils/date'

export interface DemoEntrySeed {
  date: string
  content: string
}

export interface DemoDataset {
  entries: DemoEntrySeed[]
  milestones: Milestone[]
}

function yearsAgoSameDay(baseYmd: string, years: number): string {
  const parts = parseYmd(baseYmd)
  if (!parts) return shiftDate(baseYmd, -365 * years)
  const targetYear = parts.y - years
  const day = Math.min(parts.d, daysInMonth(targetYear, parts.m))
  return ymd(targetYear, parts.m, day)
}

interface DemoTemplate {
  entries: (today: string, oneYearAgo: string, twoYearsAgo: string) => DemoEntrySeed[]
  milestones: (today: string, oneYearAgo: string) => Milestone[]
}

const TEMPLATES: Record<Language, DemoTemplate> = {
  en: {
    entries: (today, oneYearAgo, twoYearsAgo) => [
      {
        date: today,
        content: [
          'Poured a cup of coffee by the window while the morning light was still soft.',
          '',
          'This is a sample diary so you can explore Linger without signing in. Try editing this page, switching dates on the calendar, searching for words like "coffee" or "river", or opening Looking Back in the sidebar.',
          '',
          'Opened my notebook and jotted down three quiet things I want to carry into the rest of the week.',
        ].join('\n'),
      },
      {
        date: shiftDate(today, -1),
        content: [
          'Took a slow evening walk along the river after finishing work.',
          'The air was crisp and the water reflected the streetlights like thin ribbons.',
          '',
          'Cooked simple garlic pasta at home and read two chapters of my book before bed.',
        ].join('\n'),
      },
      {
        date: shiftDate(today, -3),
        content: [
          'Rain tapped against the glass all afternoon, so I ducked into a quiet corner cafe.',
          'Ordered black coffee, opened my notebook, and sketched out ideas without checking my phone once.',
          '',
          'Rainy days always make a single chapter of a book feel twice as peaceful.',
        ].join('\n'),
      },
      {
        date: shiftDate(today, -7),
        content: [
          'Sunday morning reset. Brewed fresh coffee and opened the curtains early.',
          'Flipped back through the past few pages of my notebook to see what actually mattered this week.',
          '',
          'An afternoon walk by the river cleared away the lingering noise from Friday.',
        ].join('\n'),
      },
      {
        date: shiftDate(today, -14),
        content: [
          'Decided to keep twenty quiet minutes every morning for a book and a few honest lines.',
          'Nothing elaborate—just plain text, a mug of coffee, and enough room to notice how the day feels.',
        ].join('\n'),
      },
      {
        date: shiftDate(today, -30),
        content: [
          'A month moves quickly when days blend together, yet rereading even two sentences brings the texture right back.',
          'Finished the mystery book I picked up in town and walked home while the sky turned amber.',
        ].join('\n'),
      },
      {
        date: shiftDate(today, -45),
        content: [
          'Quiet weekend at home. Simmered vegetable soup while an old jazz record played softly in the kitchen.',
          'No grand plans today, and that felt like a small gift.',
        ].join('\n'),
      },
      {
        date: shiftDate(today, -180),
        content: [
          'Half a year ago today I took the early train out to the coast with a paperback book and a thermos of coffee.',
          'Watched rain streaks slide across the train window and wrote down fragments of conversation in my notebook.',
        ].join('\n'),
      },
      {
        date: oneYearAgo,
        content: [
          'A year ago today I started keeping plain-text notes instead of letting whole seasons slip by unrecorded.',
          'Walked along the river at dusk, stopped for warm coffee, and promised myself I would keep entries short enough to sustain.',
        ].join('\n'),
      },
      {
        date: twoYearsAgo,
        content: [
          'Two years ago: a calm evening with rain outside the window and a fresh notebook on the desk.',
          'Funny how the smallest details—the sound of rain, a good book, an unhurried walk—stay brightest.',
        ].join('\n'),
      },
      {
        date: shiftDate(oneYearAgo, -3),
        content: [
          'Found a second-hand bookshop tucked behind the station and stayed until closing time.',
          'Carried home a worn paperback and scribbled a quote on the inside margin of my notebook.',
        ].join('\n'),
      },
    ],
    milestones: (today, oneYearAgo) => [
      {
        id: 'demo-m-1',
        label: 'Weekend getaway',
        date: shiftDate(today, 2),
        showBadge: true,
        emoji: '✨',
        recurring: true,
      },
      {
        id: 'demo-m-2',
        label: 'Started morning reading habit',
        date: shiftDate(today, -14),
        showBadge: true,
        emoji: '📖',
        recurring: false,
      },
      {
        id: 'demo-m-3',
        label: 'First diary entry',
        date: oneYearAgo,
        showBadge: true,
        emoji: '🎉',
        recurring: true,
      },
    ],
  },
  ja: {
    entries: (today, oneYearAgo, twoYearsAgo) => [
      {
        date: today,
        content: [
          '窓際の光がまだやわらかいうちに、朝のコーヒーを淹れた。',
          '',
          'これはログインせずに試せるサンプル日記です。文章を書き換えたり、カレンダーで別の日を開いたり、「コーヒー」「川沿い」などで検索したり、メニューの「ふりかえり」を開いたりしてみてください。',
          '',
          'お気に入りのノートを開いて、今週大切にしたいことを三つだけ書き留めた。',
        ].join('\n'),
      },
      {
        date: shiftDate(today, -1),
        content: [
          '仕事を終えてから、川沿いをゆっくり散歩した。',
          '空気がひんやりしていて、水面に街灯の光が細く揺れていた。',
          '',
          '帰宅して簡単なパスタを作り、寝る前に読みかけの本を二章だけ進めた。',
        ].join('\n'),
      },
      {
        date: shiftDate(today, -3),
        content: [
          '午後からずっと雨音が続いていたので、静かな喫茶店に入った。',
          'ブラックコーヒーを頼んでノートを広げ、スマートフォンを見ない時間を一時間だけ作る。',
          '',
          '雨の日は、同じ本の一ページでもいつもより深く心に残る気がする。',
        ].join('\n'),
      },
      {
        date: shiftDate(today, -7),
        content: [
          '日曜日の朝のリセット。豆を挽いてコーヒーを淹れ、早めにカーテンを開けた。',
          '一週間分のノートを見返すと、忙しさのなかで忘れていた小さな出来事を思い出せる。',
          '',
          '午後の川沿いの散歩で、金曜日の疲れがすっと抜けていった。',
        ].join('\n'),
      },
      {
        date: shiftDate(today, -14),
        content: [
          '毎朝二十分だけ、本と数行の記録のための静かな時間をとることにした。',
          '立派な文章じゃなくていい。コーヒーを一杯飲みながら、その日の気分を素直な言葉で残しておく。',
        ].join('\n'),
      },
      {
        date: shiftDate(today, -30),
        content: [
          '一ヶ月はあっという間に過ぎるけれど、二行でも読み返すとその日の空気まで戻ってくる。',
          '街の本屋で見つけた小説を読み終えて、夕焼けの下を歩いて帰った。',
        ].join('\n'),
      },
      {
        date: shiftDate(today, -45),
        content: [
          '家で過ごす穏やかな週末。台所で小さな音量のレコードを流しながら野菜スープを煮込んだ。',
          '特別な予定がない一日も、こうして書き残すと悪くないと思える。',
        ].join('\n'),
      },
      {
        date: shiftDate(today, -180),
        content: [
          '半年前、文庫本と温かいコーヒーを持って朝の海辺行きの電車に乗った。',
          '車窓を流れる雨の筋を眺めながら、思いついた言葉をノートに書き留めた一日。',
        ].join('\n'),
      },
      {
        date: oneYearAgo,
        content: [
          '一年前の今日、季節がそのまま通り過ぎてしまわないようにプレーンテキストで日記を書き始めた。',
          '夕暮れの川沿いを散歩して、帰り道にコーヒーを一杯。続けられる短さでいいと決めた日。',
        ].join('\n'),
      },
      {
        date: twoYearsAgo,
        content: [
          '二年前。窓の外で静かに降る雨と、机の上の新しいノート。',
          'あとから思い返すとき、いちばん鮮やかに残っているのは雨の音や一冊の本、少し遠回りした散歩のような些細な場面ばかり。',
        ].join('\n'),
      },
      {
        date: shiftDate(oneYearAgo, -3),
        content: [
          '駅裏の小さな古本屋を見つけて、閉店時間まで本棚を眺めていた。',
          '手頃な文庫本を一冊買って、印象に残った一文をノートの端に書き写した。',
        ].join('\n'),
      },
    ],
    milestones: (today, oneYearAgo) => [
      {
        id: 'demo-m-1',
        label: '週末の小旅行',
        date: shiftDate(today, 2),
        showBadge: true,
        emoji: '✨',
        recurring: true,
      },
      {
        id: 'demo-m-2',
        label: '朝読書の習慣スタート',
        date: shiftDate(today, -14),
        showBadge: true,
        emoji: '📖',
        recurring: false,
      },
      {
        id: 'demo-m-3',
        label: '最初の日記',
        date: oneYearAgo,
        showBadge: true,
        emoji: '🎉',
        recurring: true,
      },
    ],
  },
}

export function createDemoData(language: Language, today: string = todayYmd()): DemoDataset {
  const oneYearAgo = yearsAgoSameDay(today, 1)
  const twoYearsAgo = yearsAgoSameDay(today, 2)
  const template = language === 'ja' ? TEMPLATES.ja : TEMPLATES.en
  return {
    entries: template.entries(today, oneYearAgo, twoYearsAgo),
    milestones: template.milestones(today, oneYearAgo),
  }
}
