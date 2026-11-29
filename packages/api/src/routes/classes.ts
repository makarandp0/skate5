import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { z } from "zod";
import {
  registerRoutes,
  rsvpStatusSchema,
  canAssumeRole,
  userRoleSchema,
  type RsvpStatus,
  type UserRole,
  type SkateClass,
  type ClassListItem,
  type Location,
  type ManagedUser,
  type ClassAttendanceResponse,
  type ClassAttendancePerson,
  type ClassGridResponse,
  type GridCopySource,
  type Chat,
  type ChatMessage,
  type RouteHandlers,
} from "@skate5/shared";
import { db } from "../db/index.js";
import {
  toUser,
  toManagedUser,
  toSkateClass,
  toLocation,
  toSignup,
  toClassAttendancePerson,
  toBadge,
  toGridEntry,
  toGridInstructor,
  toChat,
  toChatMessage,
  toSystemEvent,
} from "../db/mappers.js";
import { authenticate } from "../middleware/auth.js";
import { sendEmail } from "../lib/email.js";
import {
  recordClassCreated,
  recordClassDeleted,
  recordClassUpdated,
  recordClassViewed,
  recordChatMessageSent,
  recordEmailSent,
  recordGridPublished,
  recordRsvpChanged,
  recordUserDeleted,
  recordUserLoggedOut,
  recordUserRoleChanged,
  recordUserUpdated,
} from "../lib/system-events.js";

const countSchema = z.coerce.number().int().nonnegative();
const jsonbStringArray = (values: string[]) => {
  return sql<string[]>`${JSON.stringify(values)}::jsonb`;
};

const stringArraysEqual = (left: string[], right: string[]): boolean => {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
};

class HttpError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

const getUserCount = async (): Promise<number> => {
  const row = await db
    .selectFrom("users")
    .select((eb) => eb.fn.countAll().as("count"))
    .where("deleted_at", "is", null)
    .executeTakeFirstOrThrow();

  return countSchema.parse(row.count);
};

const getAttendanceCounts = async (
  classId: string
): Promise<ClassAttendanceResponse["counts"]> => {
  const signupRows = await db
    .selectFrom("signups")
    .innerJoin("users", "users.id", "signups.user_id")
    .select(["signups.user_id", "signups.rsvp", "signups.updated_at"])
    .where("signups.class_id", "=", classId)
    .where("users.deleted_at", "is", null)
    .orderBy("signups.updated_at", "desc")
    .execute();
  const totalUsers = await getUserCount();
  const rsvpsByUser = new Map<string, RsvpStatus>();

  for (const row of signupRows) {
    if (!rsvpsByUser.has(row.user_id)) {
      rsvpsByUser.set(row.user_id, rsvpStatusSchema.parse(row.rsvp));
    }
  }

  const counts: ClassAttendanceResponse["counts"] = {
    yes: 0,
    maybe: 0,
    no: 0,
    none: Math.max(totalUsers - rsvpsByUser.size, 0),
  };

  for (const rsvp of rsvpsByUser.values()) {
    counts[rsvp] += 1;
  }

  return counts;
};

const getPeopleWithRsvp = async (
  classId: string,
  rsvp: Exclude<RsvpStatus, "none">
): Promise<ClassAttendancePerson[]> => {
  const rows = await db
    .selectFrom("signups")
    .innerJoin("users", "users.id", "signups.user_id")
    .select([
      "users.id as user_id",
      "users.display_name as display_name",
      "users.photo_url as photo_url",
      "signups.rsvp as rsvp",
      "signups.id as signup_id",
    ])
    .where("signups.class_id", "=", classId)
    .where("signups.rsvp", "=", rsvp)
    .where("users.deleted_at", "is", null)
    .orderBy("users.display_name", "asc")
    .execute();

  return rows.map(toClassAttendancePerson);
};

const getPeopleWithoutResponse = async (
  classId: string
): Promise<ClassAttendancePerson[]> => {
  const rows = await db
    .selectFrom("users")
    .leftJoin("signups", (join) =>
      join
        .onRef("signups.user_id", "=", "users.id")
        .on("signups.class_id", "=", classId)
    )
    .select([
      "users.id as user_id",
      "users.display_name as display_name",
      "users.photo_url as photo_url",
      "signups.rsvp as rsvp",
      "signups.id as signup_id",
    ])
    .where((eb) =>
      eb.or([
        eb("signups.id", "is", null),
        eb("signups.rsvp", "=", "none"),
      ])
    )
    .where("users.deleted_at", "is", null)
    .orderBy("users.display_name", "asc")
    .execute();

  return rows.map(toClassAttendancePerson);
};

const getFilteredAttendancePeople = async (
  classId: string,
  rsvp: RsvpStatus
): Promise<ClassAttendancePerson[]> => {
  switch (rsvp) {
    case "yes":
    case "maybe":
    case "no":
      return getPeopleWithRsvp(classId, rsvp);
    case "none":
      return getPeopleWithoutResponse(classId);
    default:
      return rsvp satisfies never;
  }
};

const getCurrentUserRsvp = async (
  classId: string,
  userId: string
): Promise<RsvpStatus> => {
  const row = await db
    .selectFrom("signups")
    .select(["rsvp"])
    .where("class_id", "=", classId)
    .where("user_id", "=", userId)
    .orderBy("updated_at", "desc")
    .executeTakeFirst();

  return row ? rsvpStatusSchema.parse(row.rsvp) : "none";
};

const getCurrentUserRsvpsByClass = async (
  userId: string
): Promise<Map<string, RsvpStatus>> => {
  const rows = await db
    .selectFrom("signups")
    .select(["class_id", "rsvp"])
    .where("user_id", "=", userId)
    .orderBy("updated_at", "desc")
    .execute();
  const rsvpsByClass = new Map<string, RsvpStatus>();

  for (const row of rows) {
    if (!rsvpsByClass.has(row.class_id)) {
      rsvpsByClass.set(row.class_id, rsvpStatusSchema.parse(row.rsvp));
    }
  }

  return rsvpsByClass;
};

const ensureClassExists = async (classId: string): Promise<void> => {
  const row = await db
    .selectFrom("classes")
    .select(["id"])
    .where("id", "=", classId)
    .where("status", "!=", "deleted")
    .executeTakeFirst();

  if (!row) {
    throw new HttpError(404, "Class not found");
  }
};

const getLocations = async ({
  activeOnly,
}: {
  activeOnly: boolean;
}): Promise<Location[]> => {
  let query = db
    .selectFrom("locations")
    .selectAll()
    .orderBy("sort_order", "asc")
    .orderBy("name", "asc");

  if (activeOnly) {
    query = query.where("active", "=", true);
  }

  const rows = await query.execute();
  return rows.map(toLocation);
};

const ensureActiveLocationExists = async (
  locationSlug: string
): Promise<void> => {
  const row = await db
    .selectFrom("locations")
    .select(["slug"])
    .where("slug", "=", locationSlug)
    .where("active", "=", true)
    .executeTakeFirst();

  if (!row) {
    throw new HttpError(400, "Location not found");
  }
};

const getClassById = async (classId: string): Promise<SkateClass | null> => {
  const row = await db
    .selectFrom("classes")
    .innerJoin("locations", "locations.slug", "classes.location_slug")
    .select([
      "classes.id as id",
      "classes.title as title",
      "classes.description as description",
      "classes.pills as pills",
      "classes.date as date",
      "classes.time as time",
      "classes.location_slug as location_slug",
      "locations.name as location_name",
      "locations.short_name as location_short_name",
      "locations.address as location_address",
      "locations.color as location_color",
      "locations.active as location_active",
      "locations.sort_order as location_sort_order",
      "classes.status as status",
      "classes.grid_published as grid_published",
      "classes.created_by as created_by",
      "classes.created_at as created_at",
      "classes.updated_at as updated_at",
    ])
    .where("classes.id", "=", classId)
    .where("classes.status", "!=", "deleted")
    .executeTakeFirst();

  if (!row) return null;

  return toSkateClass(row);
};

const getUserDisplayName = async (userId: string): Promise<string> => {
  const row = await db
    .selectFrom("users")
    .select(["display_name"])
    .where("id", "=", userId)
    .executeTakeFirst();

  return row?.display_name ?? "Someone";
};

const getRequiredUserDisplayName = async (userId: string): Promise<string> => {
  const row = await db
    .selectFrom("users")
    .select(["display_name"])
    .where("id", "=", userId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();

  if (!row) {
    throw new HttpError(404, "User not found");
  }

  return row.display_name;
};

const setClassRsvp = async ({
  classId,
  userId,
  rsvp,
}: {
  classId: string;
  userId: string;
  rsvp: RsvpStatus;
}): Promise<RsvpStatus> => {
  await ensureClassExists(classId);

  const existing = await db
    .selectFrom("signups")
    .selectAll()
    .where("class_id", "=", classId)
    .where("user_id", "=", userId)
    .executeTakeFirst();

  if (existing) {
    await db
      .updateTable("signups")
      .set({ rsvp, updated_at: new Date() })
      .where("id", "=", existing.id)
      .execute();
  } else {
    await db
      .insertInto("signups")
      .values({ class_id: classId, user_id: userId, rsvp })
      .execute();
  }

  return existing ? rsvpStatusSchema.parse(existing.rsvp) : "none";
};

const getOrCreateClassChat = async (classId: string): Promise<Chat> => {
  await ensureClassExists(classId);

  const existing = await db
    .selectFrom("chats")
    .selectAll()
    .where("topic_id", "=", classId)
    .executeTakeFirst();

  if (existing) {
    return toChat(existing);
  }

  const skateClass = await db
    .selectFrom("classes")
    .select(["id"])
    .where("id", "=", classId)
    .where("status", "!=", "deleted")
    .executeTakeFirst();

  if (!skateClass) {
    throw new HttpError(404, "Class not found");
  }

  const created = await db
    .insertInto("chats")
    .values({
      title: "Class chat",
      topic_id: classId,
    })
    .onConflict((oc) =>
      oc.column("topic_id").where("topic_id", "is not", null).doNothing()
    )
    .returningAll()
    .executeTakeFirst();

  if (created) {
    return toChat(created);
  }

  const winner = await db
    .selectFrom("chats")
    .selectAll()
    .where("topic_id", "=", classId)
    .executeTakeFirstOrThrow();

  return toChat(winner);
};

const getChatMessages = async (chatId: string): Promise<ChatMessage[]> => {
  const rows = await db
    .selectFrom("chat_messages")
    .innerJoin("users", "users.id", "chat_messages.user_id")
    .select([
      "chat_messages.id as id",
      "chat_messages.chat_id as chat_id",
      "chat_messages.user_id as user_id",
      "users.display_name as user_display_name",
      "users.photo_url as user_photo_url",
      "chat_messages.kind as kind",
      "chat_messages.text as text",
      "chat_messages.created_at as created_at",
    ])
    .where("chat_messages.chat_id", "=", chatId)
    .orderBy("chat_messages.created_at", "asc")
    .execute();

  return rows.map(toChatMessage);
};

const createChatMessage = async ({
  chatId,
  userId,
  text,
  kind,
}: {
  chatId: string;
  userId: string;
  text: string;
  kind: ChatMessage["kind"];
}): Promise<ChatMessage> => {
  const message = await db
    .insertInto("chat_messages")
    .values({
      chat_id: chatId,
      user_id: userId,
      kind,
      text,
    })
    .returning(["id"])
    .executeTakeFirstOrThrow();

  const rows = await db
    .selectFrom("chat_messages")
    .innerJoin("users", "users.id", "chat_messages.user_id")
    .select([
      "chat_messages.id as id",
      "chat_messages.chat_id as chat_id",
      "chat_messages.user_id as user_id",
      "users.display_name as user_display_name",
      "users.photo_url as user_photo_url",
      "chat_messages.kind as kind",
      "chat_messages.text as text",
      "chat_messages.created_at as created_at",
    ])
    .where("chat_messages.id", "=", message.id)
    .executeTakeFirstOrThrow();

  return toChatMessage(rows);
};

const createSystemClassMessage = async ({
  classId,
  userId,
  text,
}: {
  classId: string;
  userId: string;
  text: string;
}): Promise<void> => {
  const chat = await getOrCreateClassChat(classId);
  await createChatMessage({
    chatId: chat.id,
    userId,
    kind: "system",
    text,
  });
};

const requireAdmin = (role: Parameters<typeof canAssumeRole>[0]): void => {
  if (!canAssumeRole(role, "admin")) {
    throw new HttpError(403, "Only admins can manage the class grid");
  }
};

const requireAdminAccess = (role: UserRole, message: string): void => {
  if (!canAssumeRole(role, "admin")) {
    throw new HttpError(403, message);
  }
};

const markClassDeleted = async (classId: string): Promise<void> => {
  const row = await db
    .updateTable("classes")
    .set({
      status: "deleted",
      grid_published: false,
      updated_at: new Date(),
    })
    .where("id", "=", classId)
    .where("status", "!=", "deleted")
    .returning(["id"])
    .executeTakeFirst();

  if (!row) {
    throw new HttpError(404, "Class not found");
  }
};

const getManagedUsers = async (): Promise<ManagedUser[]> => {
  const rows = await db
    .selectFrom("users")
    .selectAll()
    .where("deleted_at", "is", null)
    .orderBy("display_name", "asc")
    .orderBy("email", "asc")
    .execute();

  return rows.map(toManagedUser);
};

const toDateKey = (value: string): string | null => {
  const dateOnly = value.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
  if (dateOnly) return dateOnly;

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;

  const year = String(parsed.getFullYear());
  const month = String(parsed.getMonth() + 1).padStart(2, "0");
  const day = String(parsed.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const shiftDateKey = (dateKey: string, days: number): string => {
  const date = new Date(`${dateKey}T00:00:00`);
  date.setDate(date.getDate() + days);

  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const getGridEntriesForClass = async (
  classId: string
): Promise<ClassGridResponse["entries"]> => {
  const rows = await db
    .selectFrom("grid_entries")
    .selectAll()
    .where("class_id", "=", classId)
    .orderBy("order", "asc")
    .orderBy("id", "asc")
    .execute();

  return rows.map(toGridEntry);
};

const getGridInstructors = async ({
  classId,
  entries,
  canManage,
}: {
  classId: string;
  entries: ClassGridResponse["entries"];
  canManage: boolean;
}): Promise<ClassGridResponse["instructors"]> => {
  const assignedUserIds = new Set<string>();

  for (const entry of entries) {
    for (const instructorId of entry.instructorIds) {
      assignedUserIds.add(instructorId);
    }
  }

  const signupRows = await db
    .selectFrom("signups")
    .select(["user_id", "rsvp", "updated_at"])
    .where("class_id", "=", classId)
    .orderBy("updated_at", "desc")
    .execute();
  const latestRsvpByUser = new Map<string, RsvpStatus>();

  for (const row of signupRows) {
    if (!latestRsvpByUser.has(row.user_id)) {
      latestRsvpByUser.set(row.user_id, rsvpStatusSchema.parse(row.rsvp));
    }
  }

  const userRows = await db
    .selectFrom("users")
    .select([
      "users.id as user_id",
      canManage ? "users.email as email" : sql<null>`NULL`.as("email"),
      "users.display_name as display_name",
      "users.photo_url as photo_url",
      "users.role as role",
      "users.deleted_at as deleted_at",
    ])
    .orderBy("users.display_name", "asc")
    .execute();

  return userRows
    .filter((row) => {
      const role = userRoleSchema.parse(row.role);
      const rsvp = latestRsvpByUser.get(row.user_id) ?? "none";
      return (
        assignedUserIds.has(row.user_id) ||
        (row.deleted_at === null &&
          canManage &&
          canAssumeRole(role, "instructor") &&
          rsvp === "yes")
      );
    })
    .map((row) =>
      toGridInstructor({
        ...row,
        rsvp: latestRsvpByUser.get(row.user_id) ?? "none",
      })
    );
};

const getClassGridResponse = async ({
  classId,
  canManage,
}: {
  classId: string;
  canManage: boolean;
}): Promise<ClassGridResponse> => {
  const classRow = await db
    .selectFrom("classes")
    .innerJoin("locations", "locations.slug", "classes.location_slug")
    .select([
      "classes.id as id",
      "classes.title as title",
      "classes.description as description",
      "classes.pills as pills",
      "classes.date as date",
      "classes.time as time",
      "classes.location_slug as location_slug",
      "locations.name as location_name",
      "locations.short_name as location_short_name",
      "locations.address as location_address",
      "locations.color as location_color",
      "locations.active as location_active",
      "locations.sort_order as location_sort_order",
      "classes.status as status",
      "classes.grid_published as grid_published",
      "classes.created_by as created_by",
      "classes.created_at as created_at",
      "classes.updated_at as updated_at",
    ])
    .where("classes.id", "=", classId)
    .where("classes.status", "!=", "deleted")
    .executeTakeFirst();

  if (!classRow) {
    throw new HttpError(404, "Class not found");
  }

  const skateClass = toSkateClass(classRow);
  if (!canManage && !skateClass.gridPublished) {
    return {
      class: skateClass,
      entries: [],
      instructors: [],
    };
  }

  const entries = await getGridEntriesForClass(classId);
  const instructors = await getGridInstructors({ classId, entries, canManage });

  return {
    class: skateClass,
    entries,
    instructors,
  };
};

const requireClassGridEntry = async ({
  classId,
  entryId,
}: {
  classId: string;
  entryId: string;
}): Promise<void> => {
  const row = await db
    .selectFrom("grid_entries")
    .select(["id"])
    .where("id", "=", entryId)
    .where("class_id", "=", classId)
    .executeTakeFirst();

  if (!row) {
    throw new HttpError(404, "Grid entry not found");
  }
};

const updateGridOrder = async ({
  classId,
  entryIds,
}: {
  classId: string;
  entryIds: string[];
}): Promise<void> => {
  const existingRows = await db
    .selectFrom("grid_entries")
    .select(["id"])
    .where("class_id", "=", classId)
    .execute();
  const existingIds = existingRows.map((row) => row.id);

  if (entryIds.length !== existingIds.length) {
    throw new HttpError(400, "Grid order must include every entry exactly once");
  }

  const seen = new Set<string>();
  for (const entryId of entryIds) {
    if (seen.has(entryId) || !existingIds.includes(entryId)) {
      throw new HttpError(
        400,
        "Grid order must include every entry exactly once"
      );
    }
    seen.add(entryId);
  }

  await db.transaction().execute(async (trx) => {
    for (const [order, entryId] of entryIds.entries()) {
      await trx
        .updateTable("grid_entries")
        .set({ order })
        .where("id", "=", entryId)
        .where("class_id", "=", classId)
        .execute();
    }
  });
};

const getClassGridCopySources = async (
  classId: string
): Promise<GridCopySource[]> => {
  const currentClass = await db
    .selectFrom("classes")
    .select(["id", "date", "location_slug"])
    .where("id", "=", classId)
    .where("status", "!=", "deleted")
    .executeTakeFirst();

  if (!currentClass) {
    throw new HttpError(404, "Class not found");
  }

  const classRows = await db
    .selectFrom("classes")
    .innerJoin("locations", "locations.slug", "classes.location_slug")
    .select([
      "classes.id as class_id",
      "classes.date as date",
      "classes.time as time",
      "classes.location_slug as location_slug",
      "locations.name as location_name",
      "locations.short_name as location_short_name",
      "locations.address as location_address",
      "locations.color as location_color",
      "locations.active as location_active",
      "locations.sort_order as location_sort_order",
    ])
    .where("classes.id", "!=", classId)
    .where("classes.status", "!=", "deleted")
    .orderBy("classes.date", "desc")
    .orderBy("classes.time", "desc")
    .execute();

  const currentDateKey = toDateKey(currentClass.date);
  if (!currentDateKey) {
    throw new HttpError(400, "Class date is invalid");
  }

  const eligibleClassRows = classRows.filter((row) => {
    const dateKey = toDateKey(row.date);
    return dateKey !== null && dateKey < currentDateKey;
  });

  const classIds = eligibleClassRows.map((row) => row.class_id);
  if (classIds.length === 0) {
    return [];
  }

  const previousDateKey = shiftDateKey(currentDateKey, -7);
  const entryRows = await db
    .selectFrom("grid_entries")
    .select(["class_id"])
    .select((eb) => eb.fn.countAll().as("entry_count"))
    .where("class_id", "in", classIds)
    .groupBy("class_id")
    .execute();

  const entryCountByClassId = new Map<string, number>();
  for (const row of entryRows) {
    entryCountByClassId.set(row.class_id, countSchema.parse(row.entry_count));
  }

  return eligibleClassRows
    .flatMap((row) => {
      const entryCount = entryCountByClassId.get(row.class_id) ?? 0;
      if (entryCount === 0) return [];

      return [
        {
          classId: row.class_id,
          date: row.date,
          time: row.time,
          location: toLocation({
            slug: row.location_slug,
            name: row.location_name,
            short_name: row.location_short_name,
            address: row.location_address,
            color: row.location_color,
            active: row.location_active,
            sort_order: row.location_sort_order,
          }),
          entryCount,
          isSameLocation: row.location_slug === currentClass.location_slug,
          isPreviousWeek: toDateKey(row.date) === previousDateKey,
        },
      ];
    })
    .slice(0, 4);
};

const copyGridFromSource = async ({
  targetClassId,
  sourceClassId,
}: {
  targetClassId: string;
  sourceClassId: string;
}): Promise<void> => {
  if (targetClassId === sourceClassId) {
    throw new HttpError(400, "Choose a different class to copy from");
  }

  await ensureClassExists(targetClassId);
  await ensureClassExists(sourceClassId);

  const sourceEntries = await getGridEntriesForClass(sourceClassId);
  if (sourceEntries.length === 0) {
    throw new HttpError(409, "Source class does not have grid entries");
  }

  await db.transaction().execute(async (trx) => {
    await trx
      .deleteFrom("grid_entries")
      .where("class_id", "=", targetClassId)
      .execute();

    for (const [index, entry] of sourceEntries.entries()) {
      await trx
        .insertInto("grid_entries")
        .values({
          class_id: targetClassId,
          order: index,
          time: entry.time,
          class_text: entry.classText,
          notes: entry.notes,
          instructor_ids: jsonbStringArray([]),
        })
        .execute();
    }
  });
};

const handlers: RouteHandlers = {
  getMe: async ({ user }) => {
    const row = await db
      .selectFrom("users")
      .selectAll()
      .where("id", "=", user.uid)
      .executeTakeFirstOrThrow();
    return toUser(row, user.role);
  },

  getUsers: async ({ user }) => {
    requireAdminAccess(user.role, "Only admins can manage users");
    return getManagedUsers();
  },

  updateUser: async ({ params, body, user }) => {
    requireAdminAccess(user.role, "Only admins can manage users");

    const current = await db
      .selectFrom("users")
      .select(["display_name", "photo_url", "role"])
      .where("id", "=", params.id)
      .where("deleted_at", "is", null)
      .executeTakeFirst();

    if (!current) {
      throw new HttpError(404, "User not found");
    }

    const currentRole = userRoleSchema.parse(current.role);
    if (body.role !== undefined) {
      if (params.id === user.uid) {
        throw new HttpError(400, "Admins cannot change their own role");
      }

      if (currentRole === "developer") {
        throw new HttpError(403, "Developer roles cannot be changed here");
      }
    }

    const changedFields: string[] = [];
    if (
      body.displayName !== undefined &&
      body.displayName !== current.display_name
    ) {
      changedFields.push("displayName");
    }

    if (body.photoUrl !== undefined && body.photoUrl !== current.photo_url) {
      changedFields.push("photoUrl");
    }

    const nextRole = body.role ?? currentRole;
    const roleChanged = nextRole !== currentRole;

    const row = await db.transaction().execute(async (trx) => {
      let update = trx
        .updateTable("users")
        .set({
          updated_at: new Date(),
        })
        .where("id", "=", params.id);

      if (body.displayName !== undefined) {
        update = update.set({ display_name: body.displayName });
      }

      if (body.photoUrl !== undefined) {
        update = update.set({ photo_url: body.photoUrl });
      }

      if (body.role !== undefined) {
        update = update.set({ role: body.role });
      }

      const updated = await update.returningAll().executeTakeFirstOrThrow();

      if (changedFields.length > 0) {
        await recordUserUpdated({
          actorUserId: user.uid,
          subjectUserId: params.id,
          changedFields,
          executor: trx,
        });
      }

      if (roleChanged) {
        await recordUserRoleChanged({
          actorUserId: user.uid,
          subjectUserId: params.id,
          previousRole: currentRole,
          nextRole,
          executor: trx,
        });
      }

      return updated;
    });

    return toManagedUser(row);
  },

  deleteUser: async ({ params, user }) => {
    requireAdminAccess(user.role, "Only admins can manage users");

    if (params.id === user.uid) {
      throw new HttpError(400, "Admins cannot delete their own account");
    }

    const current = await db
      .selectFrom("users")
      .select(["id", "role"])
      .where("id", "=", params.id)
      .where("deleted_at", "is", null)
      .executeTakeFirst();

    if (!current) {
      throw new HttpError(404, "User not found");
    }

    const currentRole = userRoleSchema.parse(current.role);
    if (currentRole === "developer") {
      throw new HttpError(403, "Developer accounts cannot be deleted here");
    }

    await db.transaction().execute(async (trx) => {
      await trx
        .updateTable("users")
        .set({ deleted_at: new Date(), updated_at: new Date() })
        .where("id", "=", params.id)
        .where("deleted_at", "is", null)
        .executeTakeFirstOrThrow();

      await recordUserDeleted({
        actorUserId: user.uid,
        subjectUserId: params.id,
        executor: trx,
      });
    });

    return { ok: true };
  },

  recordLogout: async ({ user }) => {
    await recordUserLoggedOut({ userId: user.uid });
    return { ok: true };
  },

  getSystemEvents: async ({ user }) => {
    if (!canAssumeRole(user.role, "developer")) {
      throw new HttpError(403, "Only developers can view system events");
    }

    const rows = await db
      .selectFrom("system_events")
      .selectAll()
      .orderBy("occurred_at", "desc")
      .orderBy("id", "desc")
      .limit(100)
      .execute();

    return rows.map(toSystemEvent);
  },

  getClasses: async ({ user }) => {
    const rows = await db
      .selectFrom("classes")
      .innerJoin("locations", "locations.slug", "classes.location_slug")
      .select([
        "classes.id as id",
        "classes.title as title",
        "classes.description as description",
        "classes.pills as pills",
        "classes.date as date",
        "classes.time as time",
        "classes.location_slug as location_slug",
        "locations.name as location_name",
        "locations.short_name as location_short_name",
        "locations.address as location_address",
        "locations.color as location_color",
        "locations.active as location_active",
        "locations.sort_order as location_sort_order",
        "classes.status as status",
        "classes.grid_published as grid_published",
        "classes.created_by as created_by",
        "classes.created_at as created_at",
        "classes.updated_at as updated_at",
      ])
      .where("classes.status", "!=", "deleted")
      .orderBy("classes.date", "asc")
      .execute();
    const rsvpsByClass = await getCurrentUserRsvpsByClass(user.uid);

    return rows.map((row): ClassListItem => {
      const skateClass = toSkateClass(row);

      return {
        ...skateClass,
        currentUserRsvp: rsvpsByClass.get(skateClass.id) ?? "none",
      };
    });
  },

  getLocations: async () => {
    return getLocations({ activeOnly: true });
  },

  getClass: async ({ params, user }) => {
    const skateClass = await getClassById(params.id);

    if (skateClass) {
      await recordClassViewed({
        actorUserId: user.uid,
        classId: skateClass.id,
        date: skateClass.date,
        time: skateClass.time,
        locationSlug: skateClass.locationSlug,
      });
    }

    return skateClass;
  },

  createClass: async ({ body, user }) => {
    if (!canAssumeRole(user.role, "admin")) {
      throw new HttpError(403, "Only admins can create classes");
    }

    await ensureActiveLocationExists(body.locationSlug);

    const row = await db
      .insertInto("classes")
      .values({
        title: "",
        description: null,
        pills: jsonbStringArray(body.pills),
        date: body.date,
        time: body.time ?? null,
        location_slug: body.locationSlug,
        status: body.status,
        created_by: user.uid,
      })
      .returning(["id"])
      .executeTakeFirstOrThrow();

    const userDisplayName = await getUserDisplayName(user.uid);
    await recordClassCreated({
      actorUserId: user.uid,
      classId: row.id,
      date: body.date,
      time: body.time ?? null,
      status: body.status,
      locationSlug: body.locationSlug,
    });
    await createSystemClassMessage({
      classId: row.id,
      userId: user.uid,
      text: `Class created by ${userDisplayName}.`,
    });

    const skateClass = await getClassById(row.id);
    if (!skateClass) {
      throw new HttpError(404, "Class not found");
    }

    return skateClass;
  },

  updateClass: async ({ params, body, user }) => {
    if (!canAssumeRole(user.role, "admin")) {
      throw new HttpError(403, "Only admins can update classes");
    }

    await ensureActiveLocationExists(body.locationSlug);

    const current = await getClassById(params.id);
    if (!current) {
      throw new HttpError(404, "Class not found");
    }

    const changedFields: string[] = [];
    if ((body.time ?? null) !== current.time) {
      changedFields.push("time");
    }
    if (body.locationSlug !== current.locationSlug) {
      changedFields.push("locationSlug");
    }
    if (body.status !== current.status) {
      changedFields.push("status");
    }
    if (!stringArraysEqual(body.pills, current.pills)) {
      changedFields.push("pills");
    }

    const row = await db
      .updateTable("classes")
      .set({
        title: "",
        description: null,
        pills: jsonbStringArray(body.pills),
        time: body.time ?? null,
        location_slug: body.locationSlug,
        status: body.status,
        updated_at: new Date(),
      })
      .where("id", "=", params.id)
      .where("status", "!=", "deleted")
      .returning(["id"])
      .executeTakeFirst();

    if (!row) {
      throw new HttpError(404, "Class not found");
    }

    const userDisplayName = await getUserDisplayName(user.uid);
    if (changedFields.length > 0) {
      await recordClassUpdated({
        actorUserId: user.uid,
        classId: row.id,
        changedFields,
        date: current.date,
        time: body.time ?? null,
        status: body.status,
        locationSlug: body.locationSlug,
      });
    }
    await createSystemClassMessage({
      classId: row.id,
      userId: user.uid,
      text: `Class updated by ${userDisplayName}.`,
    });

    const skateClass = await getClassById(row.id);
    if (!skateClass) {
      throw new HttpError(404, "Class not found");
    }

    return skateClass;
  },

  deleteClass: async ({ params, user }) => {
    if (!canAssumeRole(user.role, "admin")) {
      throw new HttpError(403, "Only admins can delete classes");
    }

    const current = await getClassById(params.id);
    if (!current) {
      throw new HttpError(404, "Class not found");
    }

    await markClassDeleted(params.id);
    await recordClassDeleted({
      actorUserId: user.uid,
      classId: params.id,
      date: current.date,
      time: current.time,
      locationSlug: current.locationSlug,
    });
    return { ok: true };
  },

  getClassSignups: async ({ params }) => {
    await ensureClassExists(params.id);

    const rows = await db
      .selectFrom("signups")
      .selectAll()
      .where("class_id", "=", params.id)
      .execute();
    return rows.map(toSignup);
  },

  getClassAttendance: async ({ params, user }) => {
    await ensureClassExists(params.id);

    const [counts, currentUserRsvp, people] = await Promise.all([
      getAttendanceCounts(params.id),
      getCurrentUserRsvp(params.id, user.uid),
      getFilteredAttendancePeople(params.id, params.rsvp),
    ]);

    return { counts, currentUserRsvp, people };
  },

  rsvp: async ({ params, body, user }) => {
    const previousRsvp = await setClassRsvp({
      classId: params.id,
      userId: user.uid,
      rsvp: body.rsvp,
    });
    if (previousRsvp !== body.rsvp) {
      const userDisplayName = await getUserDisplayName(user.uid);
      const skateClass = await getClassById(params.id);
      if (!skateClass) {
        throw new HttpError(404, "Class not found");
      }

      await recordRsvpChanged({
        actorUserId: user.uid,
        subjectUserId: user.uid,
        classId: params.id,
        date: skateClass.date,
        previousRsvp,
        nextRsvp: body.rsvp,
      });
      await createSystemClassMessage({
        classId: params.id,
        userId: user.uid,
        text: `${userDisplayName} RSVPed ${body.rsvp}.`,
      });
    }
    return { ok: true };
  },

  setUserRsvp: async ({ params, body, user }) => {
    if (!canAssumeRole(user.role, "admin")) {
      throw new HttpError(403, "Only admins can RSVP for others");
    }

    const [actorDisplayName, targetDisplayName] = await Promise.all([
      getUserDisplayName(user.uid),
      getRequiredUserDisplayName(params.userId),
    ]);
    const previousRsvp = await setClassRsvp({
      classId: params.id,
      userId: params.userId,
      rsvp: body.rsvp,
    });

    if (previousRsvp !== body.rsvp) {
      const skateClass = await getClassById(params.id);
      if (!skateClass) {
        throw new HttpError(404, "Class not found");
      }

      await recordRsvpChanged({
        actorUserId: user.uid,
        subjectUserId: params.userId,
        classId: params.id,
        date: skateClass.date,
        previousRsvp,
        nextRsvp: body.rsvp,
      });
      await createSystemClassMessage({
        classId: params.id,
        userId: user.uid,
        text: `${actorDisplayName} set ${targetDisplayName}'s RSVP to ${body.rsvp}.`,
      });
    }

    return { ok: true };
  },

  getClassChat: async ({ params }) => {
    const chat = await getOrCreateClassChat(params.id);
    const messages = await getChatMessages(chat.id);
    return { chat, messages };
  },

  sendClassChatMessage: async ({ params, body, user }) => {
    const chat = await getOrCreateClassChat(params.id);
    const text = body.text.trim();
    const message = await createChatMessage({
      chatId: chat.id,
      userId: user.uid,
      kind: "user",
      text,
    });

    await recordChatMessageSent({
      actorUserId: user.uid,
      chatId: chat.id,
      classId: params.id,
      messageId: message.id,
      kind: message.kind,
      textLength: text.length,
    });

    return message;
  },

  getBadges: async () => {
    const rows = await db.selectFrom("badges").selectAll().execute();
    return rows.map(toBadge);
  },

  createBadge: async ({ body }) => {
    const row = await db
      .insertInto("badges")
      .values({
        text: body.text,
        group: body.group ?? null,
        color: body.color,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return toBadge(row);
  },

  getClassGrid: async ({ params, user }) => {
    const response = await getClassGridResponse({
      classId: params.id,
      canManage: canAssumeRole(user.role, "admin"),
    });

    await recordClassViewed({
      actorUserId: user.uid,
      classId: response.class.id,
      date: response.class.date,
      time: response.class.time,
      locationSlug: response.class.locationSlug,
    });

    return response;
  },

  createClassGridEntry: async ({ params, body, user }) => {
    requireAdmin(user.role);
    await ensureClassExists(params.id);

    await db
      .insertInto("grid_entries")
      .values({
        class_id: params.id,
        order: body.order,
        time: body.time ?? null,
        class_text: body.classText ?? null,
        notes: body.notes ?? null,
        instructor_ids: jsonbStringArray(body.instructorIds),
      })
      .execute();

    return getClassGridResponse({ classId: params.id, canManage: true });
  },

  updateClassGridEntry: async ({ params, body, user }) => {
    requireAdmin(user.role);
    await ensureClassExists(params.id);
    await requireClassGridEntry({
      classId: params.id,
      entryId: params.entryId,
    });

    await db
      .updateTable("grid_entries")
      .set({
        order: body.order,
        time: body.time ?? null,
        class_text: body.classText ?? null,
        notes: body.notes ?? null,
        instructor_ids: jsonbStringArray(body.instructorIds),
      })
      .where("id", "=", params.entryId)
      .where("class_id", "=", params.id)
      .execute();

    return getClassGridResponse({ classId: params.id, canManage: true });
  },

  deleteClassGridEntry: async ({ params, user }) => {
    requireAdmin(user.role);
    await ensureClassExists(params.id);

    await db.transaction().execute(async (trx) => {
      await trx
        .deleteFrom("grid_entries")
        .where("id", "=", params.entryId)
        .where("class_id", "=", params.id)
        .execute();

      const rows = await trx
        .selectFrom("grid_entries")
        .select(["id"])
        .where("class_id", "=", params.id)
        .orderBy("order", "asc")
        .orderBy("id", "asc")
        .execute();

      for (const [order, row] of rows.entries()) {
        await trx
          .updateTable("grid_entries")
          .set({ order })
          .where("id", "=", row.id)
          .where("class_id", "=", params.id)
          .execute();
      }
    });

    return getClassGridResponse({ classId: params.id, canManage: true });
  },

  reorderClassGridEntries: async ({ params, body, user }) => {
    requireAdmin(user.role);
    await ensureClassExists(params.id);
    await updateGridOrder({ classId: params.id, entryIds: body.entryIds });

    return getClassGridResponse({ classId: params.id, canManage: true });
  },

  getClassGridCopySources: async ({ params, user }) => {
    requireAdmin(user.role);
    return getClassGridCopySources(params.id);
  },

  copyClassGrid: async ({ params, body, user }) => {
    requireAdmin(user.role);
    await copyGridFromSource({
      targetClassId: params.id,
      sourceClassId: body.sourceClassId,
    });
    return getClassGridResponse({ classId: params.id, canManage: true });
  },

  publishClassGrid: async ({ params, body, user }) => {
    requireAdmin(user.role);

    const current = await getClassById(params.id);
    if (!current) {
      throw new HttpError(404, "Class not found");
    }

    const row = await db
      .updateTable("classes")
      .set({
        grid_published: body.published,
        updated_at: new Date(),
      })
      .where("id", "=", params.id)
      .where("status", "!=", "deleted")
      .returningAll()
      .executeTakeFirst();

    if (!row) {
      throw new HttpError(404, "Class not found");
    }

    const userDisplayName = await getUserDisplayName(user.uid);
    if (current.gridPublished !== body.published) {
      await recordGridPublished({
        actorUserId: user.uid,
        classId: params.id,
        published: body.published,
        date: current.date,
      });
    }
    await createSystemClassMessage({
      classId: params.id,
      userId: user.uid,
      text: body.published
        ? `Grid published by ${userDisplayName}.`
        : `Grid unpublished by ${userDisplayName}.`,
    });

    return getClassGridResponse({ classId: params.id, canManage: true });
  },

  sendEmail: async ({ body, user }) => {
    if (!canAssumeRole(user.role, "admin")) {
      throw new HttpError(403, "Only admins can send email");
    }

    const response = await sendEmail({
      input: body,
    });

    await recordEmailSent({
      actorUserId: user.uid,
      emailId: response.id,
      subject: body.subject,
      toCount: body.to.length,
      ccCount: body.cc.length,
      bccCount: body.bcc.length,
    });

    return response;
  },
};

export const classRoutes = (app: FastifyInstance): void => {
  app.addHook("onRequest", authenticate);
  registerRoutes(app, handlers);
};
