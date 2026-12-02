-- Routines (agent routines.ts): how one person likes one kind of task done, learned from
-- their conversations and kept as memory files at routines/<name>.md, beside the root
-- files and the daily notes. Only the path rule changes.

alter table public.memory_files drop constraint memory_files_path_check;
alter table public.memory_files add constraint memory_files_path_check check (
  path ~ '^(SOUL|IDENTITY|USER|MEMORY)\.md$'
  or path ~ '^memory/\d{4}-\d{2}-\d{2}\.md$'
  or path ~ '^routines/[a-z0-9][a-z0-9-]{0,39}\.md$'
);
