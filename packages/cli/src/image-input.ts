import type { Message, ContentPart, Lang } from '@shenlan/core';
import { IMAGE_MIMES, encodeImageAsDataUrl, isVisionModelInCatalog } from '@shenlan/core';
import { resolve, extname } from 'node:path';

export function imageReferences(input: string): string[] {
  return [...input.matchAll(/(?:^|\s)@(?:"([^"\r\n]+)"|([^\s"]+))/gu)]
    .map(ref => ref[1] ?? ref[2]!.replace(/[.,;:!?\])}。，、；：！？）】]+$/u, ''))
    .filter(path => Object.hasOwn(IMAGE_MIMES, extname(path).toLowerCase()));
}

export function hasImageParts(messages: Message[]): boolean {
  return messages.some(message => Array.isArray(message.content)
    && message.content.some(part => part.type === 'image_url'));
}

export function imageTaskError(lang?: Lang, missingAttachment = false): string {
  if (missingAttachment) {
    return lang === 'zh-CN' ? '图片任务已停止：无法读取引用的图片文件。'
      : 'Image task stopped because the referenced image files could not be read.';
  }
  return lang === 'zh-CN' ? '图片任务已停止：没有配置可确认支持图片理解的视觉模型。'
    : 'Image task stopped because no configured vision model is confirmed to support image understanding.';
}

/** 首轮直传：成功替换最后一条 user 消息返回 true；无图片/非视觉模型/全部失败返回 false */
export function attachInputImages(
  messages: Message[],
  input: string,
  model: string,
  cwd: string,
  refs = imageReferences(input),
): boolean {
  if (!isVisionModelInCatalog(model)) return false;
  const imageParts: ContentPart[] = [];
  for (const filePath of refs) {
    try {
      const encoded = encodeImageAsDataUrl(resolve(cwd, filePath));
      if (encoded.ok) imageParts.push({ type: 'image_url', image_url: { url: encoded.dataUrl } });
    } catch { /* A file may become unreadable after it is referenced. */ }
  }
  if (imageParts.length === 0) return false;
  const userMsgs = messages.filter((m) => m.role === 'user');
  if (userMsgs.length === 0) return false;
  const last = userMsgs[userMsgs.length - 1]!;
  messages[messages.indexOf(last)] = {
    ...last,
    content: [{ type: 'text', text: input }, ...imageParts],
  };
  return true;
}
