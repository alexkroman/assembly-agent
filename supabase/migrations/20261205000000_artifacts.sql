-- Artifacts (agent artifacts.ts): Markdown files the assistant writes for one person to
-- keep, at artifacts/<name>.md beside the root files, the daily notes and the routines,
-- viewed and edited on the Memory page like the rest. Only the path rule changes.

alter table public.memory_files drop constraint memory_files_path_check;
alter table public.memory_files add constraint memory_files_path_check check (
  path ~ '^(SOUL|IDENTITY|USER|MEMORY|NOTIFICATIONS)\.md$'
  or path ~ '^memory/\d{4}-\d{2}-\d{2}\.md$'
  or path ~ '^routines/[a-z0-9][a-z0-9-]{0,39}\.md$'
  or path ~ '^artifacts/[a-z0-9][a-z0-9-]{0,47}\.md$'
);
