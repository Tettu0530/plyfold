import { File, FileArchive, FileAudio, FileImage, FileSpreadsheet, FileText, FileType, FileVideo, ImageIcon } from "lucide-react";

import { extOf, fileKindOf, type FileKind } from "@/lib/fileKind";
import { cn } from "@/lib/utils";

const ARCHIVES = new Set(["zip", "gz", "tgz", "bz2", "xz", "zst", "7z", "rar", "tar", "jar", "dmg", "iso"]);

const ICON: Record<FileKind, typeof File> = {
  image: ImageIcon,
  svg: FileImage,
  pdf: FileType,
  video: FileVideo,
  audio: FileAudio,
  table: FileSpreadsheet,
  markdown: FileText,
  text: FileText,
  office: File,
  binary: File,
};

/** A file's icon, by how the viewer shows it */
export function FileKindIcon({ path, className }: { path: string; className?: string }) {
  const Icon = ARCHIVES.has(extOf(path)) ? FileArchive : ICON[fileKindOf(path)];
  return <Icon className={cn("size-3.5 shrink-0 text-muted-foreground", className)} aria-hidden />;
}
