// The phone's own share menu, for taking an answer or a picture to another app

export const shares = () => typeof navigator.share === "function";

/** Closing the menu without choosing counts as a refusal */
const quietly = (sharing: Promise<void>) => sharing.catch(() => {});

export const shareText = (text: string) => quietly(navigator.share({ text }));

export async function shareFile(src: string) {
  try {
    const answer = await fetch(src, { credentials: "include" });
    if (!answer.ok) return;
    const picture = await answer.blob();
    const file = new File([picture], `image.${picture.type.split("/")[1] ?? "png"}`, { type: picture.type });
    if (navigator.canShare?.({ files: [file] })) await quietly(navigator.share({ files: [file] }));
  } catch {
    // The computer is out of reach, which the page says already
  }
}
