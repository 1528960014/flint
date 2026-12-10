import { Avatar, AvatarFallback } from '@/ui';
import { Box, Clock, Code2, FileText, Globe, Image, Music, Notebook, Sparkles, Timer, Video } from 'lucide-react';

const symbols = new Map([
  ['box', Box], ['clock', Clock], ['timer', Timer], ['code', Code2], ['terminal', Code2], ['json', Code2],
  ['music', Music], ['player', Music], ['note', Notebook], ['notebook', Notebook], ['document', FileText],
  ['globe', Globe], ['browser', Globe], ['image', Image], ['video', Video], ['bilibili', Video],
]);
export function SparkAvatar({ icon, name }: { icon?: string; name: string }) {
  const symbol = icon?.replace(/^(skeuo|lucide):/, '').toLowerCase();
  const Glyph = symbols.get(symbol ?? '') ?? Sparkles;
  const emoji = icon && icon.length <= 20 && /^\p{Extended_Pictographic}[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]*$/u.test(icon);
  return <Avatar size="lg" title={name} className="rounded-lg"><AvatarFallback>
    {emoji ? icon : <Glyph className="h-4 w-4" />}
  </AvatarFallback></Avatar>;
}
