import { useSyncExternalStore } from 'react';
import { readsPdf, seesPictures } from '../../connectors/types';
import { SIGNATURE } from '../../engine/assets';
import type { Chat } from '../../model/chat';
import { without } from '../../model/fields';
import type { Route, RouteFailure } from '../../runtime/models/assignment';
import { seesPicturesNow } from '../../runtime/models/connections';
import { addDraftFile, addDraftPicture, type FileAdded, TEXT_FILE_BYTES } from '../../runtime/files/attachments';
import { NO_PICTURES, UNKNOWN_PICTURES } from '../common/words';
import { useChildren, useSession } from '../session';
import { useToast } from '../toast';

// sees null is unknown and asks on next attachment; moved null means no imported pictures to opt in.
export function useChatAttachments(id: string | null, key: string, chat: Chat, route: Route | RouteFailure) {
  const session = useSession();
  const { drafts, store } = session;
  const toast = useToast();
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.attachments(key));
  const brought = useChildren('inlay', id).some(({ value }) => !value.attached && value.type !== SIGNATURE);
  const sees = 'kind' in route ? false : route.model.input === null && !route.model.pictures ? null : seesPictures(route.model);

  // A picture by its type, since the browser names every picture it draws; any other file is read for
  // its text (a PDF's pages, a zip's text files, or the file itself).
  async function attach(files: File[]) {
    const pictures = files.filter(({ type }) => type.startsWith('image/'));
    const texts = files.filter((file) => !pictures.includes(file));
    const added = await Promise.all(texts.map((file) => addDraftFile(session, key, file, !('kind' in route) && readsPdf(route.model))));
    const count = (kind: FileAdded['kind']) => added.filter((result) => result.kind === kind).length;
    const skipped = added.reduce((sum, result) => sum + (result.kind === 'added' ? result.skipped : 0), 0);
    if (count('too-large')) toast.show(`글자가 ${TEXT_FILE_BYTES / 1024 / 1024}MB를 넘는 파일 ${count('too-large')}개는 넣지 않았어요.`);
    if (count('not-text')) toast.show(`읽을 수 없는 형식의 파일 ${count('not-text')}개는 넣지 않았어요.`);
    if (count('no-text')) toast.show(`글자를 찾지 못한 파일 ${count('no-text')}개는 넣지 않았어요. 스캔한 PDF는 PDF를 읽는 모델에서만 넣을 수 있어요.`);
    if (count('unreadable')) toast.show(`열 수 없는 PDF나 ZIP ${count('unreadable')}개는 넣지 않았어요. 암호가 걸려 있거나 손상된 파일이에요.`);
    if (skipped) toast.show(`ZIP 안의 텍스트가 아닌 파일 ${skipped}개는 빼고 넣었어요.`);
    if (!pictures.length) return;
    if ('kind' in route || !(await seesPicturesNow(session, route))) return toast.show(sees === null ? UNKNOWN_PICTURES : NO_PICTURES);
    const drawn = await Promise.all(pictures.map((file) => addDraftPicture(session, key, file)));
    const refused = drawn.filter((ok) => !ok).length;
    if (refused) toast.show(`열 수 없는 이미지 ${refused}개는 넣지 않았어요.`);
  }

  function sendMoved(on: boolean) {
    if (!id) return;
    toast.settled(store.update('chat', id, (current) => (on ? { ...current, movedPictures: true as const } : without(current, 'movedPictures'))));
  }

  return {
    attachments: { draft, sees, moved: brought ? chat.movedPictures === true : null },
    actions: { attach: (files: File[]) => void attach(files), detach: (name: string) => drafts.detach(key, name), sendMoved },
  };
}
