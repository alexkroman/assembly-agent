-- NOTIFICATIONS.md (agent memory.ts): a fifth root file, what one person wants to hear
-- about from their watches and alerts, what never, and how it's said. Only the path rule
-- changes.

alter table public.memory_files drop constraint memory_files_path_check;
alter table public.memory_files add constraint memory_files_path_check check (
  path ~ '^(SOUL|IDENTITY|USER|MEMORY|NOTIFICATIONS)\.md$'
  or path ~ '^memory/\d{4}-\d{2}-\d{2}\.md$'
  or path ~ '^routines/[a-z0-9][a-z0-9-]{0,39}\.md$'
);
