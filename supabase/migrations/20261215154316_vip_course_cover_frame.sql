alter table public.custom_course_meta
  add column cover_frame jsonb,
  add constraint custom_course_meta_cover_frame_check check (
    case
      when cover_frame is null then true
      when jsonb_typeof(cover_frame) = 'object'
        and jsonb_typeof(cover_frame -> 'x') = 'number'
        and jsonb_typeof(cover_frame -> 'y') = 'number'
        and jsonb_typeof(cover_frame -> 'zoom') = 'number'
      then coalesce(
        kind = 'vip'
        and cover_frame ->> 'fit' in ('cover', 'contain')
        and (cover_frame ->> 'x')::numeric between 0 and 100
        and (cover_frame ->> 'y')::numeric between 0 and 100
        and (cover_frame ->> 'zoom')::numeric between 1 and 3,
        false
      )
      else false
    end
  );
