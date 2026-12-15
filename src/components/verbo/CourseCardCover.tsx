import { ImageIcon, type LucideIcon } from "lucide-react";
import { SignedImg } from "@/components/verbo/SignedMedia";
import { courseCoverImageStyle, type CourseCoverFrame } from "@/lib/course-cover-frame";

export function CourseCardCover({ title, image, frame, badgeLabel, badgeIcon: BadgeIcon }: {
  title: string;
  image?: string;
  frame?: CourseCoverFrame;
  badgeLabel: string;
  badgeIcon: LucideIcon;
}) {
  return (
    <div className="relative aspect-[16/10] w-full overflow-hidden bg-gradient-to-br from-[#f38934] to-[#c2410c]">
      {image ? (
        <div className={`verbo-ease-out-expo absolute inset-0 transition-transform duration-700 ${frame?.fit === "contain" ? "" : "group-hover:scale-[1.04]"}`}>
          <SignedImg src={image} alt="" className="h-full w-full" style={courseCoverImageStyle(frame)} />
        </div>
      ) : (
        <div className="absolute inset-0 flex items-center justify-center text-white/30">
          <ImageIcon className="h-10 w-10" />
        </div>
      )}
      <div className="pointer-events-none absolute inset-0" style={{
        backgroundImage: "linear-gradient(to top, rgba(1,20,32,0.88) 0%, rgba(1,20,32,0.55) 32%, rgba(1,20,32,0.10) 62%, rgba(1,20,32,0) 100%)",
      }} />
      <div className="absolute inset-x-0 bottom-0 p-5">
        <div className="inline-flex items-center gap-1.5 rounded-full bg-white/15 px-2.5 py-0.5 text-[11px] font-semibold text-white backdrop-blur-md">
          <BadgeIcon className="h-3 w-3" /> {badgeLabel}
        </div>
        <div className="mt-1.5 text-xl font-semibold leading-[1.1] tracking-[-0.02em] text-white">{title}</div>
      </div>
    </div>
  );
}
