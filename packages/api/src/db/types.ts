import type { Generated } from "kysely";

export interface Database {
  users: UsersTable;
  locations: LocationsTable;
  classes: ClassesTable;
  signups: SignupsTable;
  badges: BadgesTable;
  grid_entries: GridEntriesTable;
  chats: ChatsTable;
  chat_messages: ChatMessagesTable;
  chat_members: ChatMembersTable;
  system_events: SystemEventsTable;
}

export interface UsersTable {
  id: Generated<string>;
  firebase_uid: string;
  email: string;
  display_name: string;
  photo_url: string | null;
  role: string;
  last_login_at: Date | null;
  last_seen_at: Date | null;
  deleted_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface LocationsTable {
  slug: string;
  name: string;
  short_name: string;
  address: string;
  color: string;
  active: Generated<boolean>;
  sort_order: Generated<number>;
}

export interface ClassesTable {
  id: Generated<string>;
  title: string;
  description: string | null;
  pills: Generated<string[]>;
  date: string;
  time: string | null;
  location_slug: string;
  status: string;
  grid_published: Generated<boolean>;
  created_by: string;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface SignupsTable {
  id: Generated<string>;
  class_id: string;
  user_id: string;
  rsvp: string;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface BadgesTable {
  id: Generated<string>;
  text: string;
  group: string | null;
  color: string;
}

export interface GridEntriesTable {
  id: Generated<string>;
  class_id: string;
  order: Generated<number>;
  time: string | null;
  class_text: string | null;
  notes: string | null;
  instructor_ids: Generated<string[]>;
}

export interface ChatsTable {
  id: Generated<string>;
  title: string | null;
  topic_id: string | null;
  created_at: Generated<Date>;
}

export interface ChatMessagesTable {
  id: Generated<string>;
  chat_id: string;
  user_id: string;
  kind: string;
  text: string;
  created_at: Generated<Date>;
}

export interface ChatMembersTable {
  id: Generated<string>;
  chat_id: string;
  user_id: string;
  joined_at: Generated<Date>;
}

export interface SystemEventsTable {
  id: Generated<string>;
  type: string;
  actor_user_id: string | null;
  subject_user_id: string | null;
  entity_type: string | null;
  entity_id: string | null;
  summary: string;
  metadata: Generated<Record<string, unknown>>;
  occurred_at: Generated<Date>;
}
