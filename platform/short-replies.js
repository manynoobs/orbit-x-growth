// Match portable human greetings and validate warm contextual replies for blue-V originals.
import corpus from '../comments/preview.json' with {type:'json'};

const BASE_CHOICES = [
 '活人在此', '过来浇个朋友', '来串门啦', '举手报到', '活人报道',
 '来交个朋友', '前排打个招呼', '来逛逛摊位', '一起玩呀', '欢迎新朋友',
 '同频打个招呼', '来凑个热闹', '路过打招呼', '真活人来报到', '来认识一下',
 '今天也来串门', '过来唠唠嗑', '很高兴认识你', '一起慢慢成长', '一起加油',
 '加油', '一起努力',
];

const FORBIDDEN_REPLY = /https?:\/\/|www\.|[#＃@]|SKIP|已[关關赞讚粉]|私信|加[微群vV]|返佣|代充|领[券獎奖]|下[单單]|点[击擊]|链[接結]|互[赞讚]必回|秒回|[关關]必回|求[关關]注|互粉必回/iu;
const ALLOWED_CHARS = /^[\p{Script=Han}0-9A-Za-z\s，。！？、～~!?…·\-—「」『』()（）👋🤝✨☕🌸😄🙌😊🎉❤️🔥👍👌]+$/u;

export function cleanReplyText(text) {
 if (typeof text !== 'string') return '';
 return text.trim().replace(/^[「『"“'‘]+|[」』"”'’]+$/g, '').trim();
}

export function shortReplyChoices(item) {
 const choices = new Set(BASE_CHOICES);
 for (const row of [...corpus.replies, ...(item?.directReplies || [])]) {
  const body = String(row.body || '').replace(/^(?:@[A-Za-z0-9_]+\s*)+/, '').split(/[#＃]|https?:\/\//)[0].trim();
  for (const greeting of ['活人在此', '过来浇个朋友']) if (body.includes(greeting)) choices.add(greeting);
  if (String(row.parent || '') !== String(item?.inboundId)) continue;
  for (const fragment of body.split(/[，。；！？、,;!?\n]+/)) {
   const text = fragment.trim();
   if (text !== body && /^[\p{Script=Han}]+$/u.test(text) && !/已关|已關|已赞|已讚|私信|我的|我觉得|我每天/.test(text)) choices.add(text);
  }
 }
 return [...choices].filter((text) => /^[\p{Script=Han}]{2,8}$/u.test(text));
}

export function validSocialReply(text, item) {
 const cleaned = cleanReplyText(text);
 if (!cleaned || /[\r\n]/.test(cleaned)) return false;
 if (shortReplyChoices(item).includes(cleaned)) return true;
 const chars = Array.from(cleaned);
 if (chars.length < 4 || chars.length > 26) return false;
 if (FORBIDDEN_REPLY.test(cleaned)) return false;
 if (!ALLOWED_CHARS.test(cleaned)) return false;
 const hanCount = (cleaned.match(/\p{Script=Han}/gu) || []).length;
 return hanCount >= 3;
}
