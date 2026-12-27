-- T COIN permanent data table
-- Supabase dashboard -> SQL Editor -> New query -> ye poora paste karke Run dabao.

create table if not exists public.tcoin_state (
  id int primary key,
  data jsonb not null
);

-- Table ko public se band rakho. Server service_role key se aayega,
-- wo key RLS ko bypass karti hai, isliye koi policy nahi chahiye.
alter table public.tcoin_state enable row level security;
