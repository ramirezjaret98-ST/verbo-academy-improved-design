import { createClient } from "jsr:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const STORAGE_BATCH_SIZE = 100;

async function removeStudentFiles(admin: ReturnType<typeof createClient>, uuid: string) {
  let found = false;
  for (;;) {
    const { data: files, error: listError } = await admin
      .rpc("pending_student_file_deletions", { p_student_id: uuid })
      .limit(STORAGE_BATCH_SIZE);
    if (listError) return { ok: false, found: false };
    if (!files?.length) return { ok: true, found };
    found = true;

    const filesByBucket = new Map<string, string[]>();
    for (const file of files as { bucket: string; object_path: string }[]) {
      const paths = filesByBucket.get(file.bucket) ?? [];
      paths.push(file.object_path);
      filesByBucket.set(file.bucket, paths);
    }

    for (const [bucket, paths] of filesByBucket) {
      const { error: removeError } = await admin.storage.from(bucket).remove(paths);
      if (removeError) return { ok: false, found: true };
      const { error: ackError } = await admin.rpc("ack_student_file_deletions", {
        p_student_id: uuid,
        p_bucket: bucket,
        p_paths: paths,
      });
      if (ackError) return { ok: false, found: true };
    }
    if (files.length < STORAGE_BATCH_SIZE) return { ok: true, found: true };
  }
}

function response(status: number, payload: { error: string } | { ok: true }) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function pendingFilesResponse() {
  return response(503, { error: "The account was deleted. Some files are still pending deletion. Retry this action to finish." });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }

  const authHeader = req.headers.get("Authorization") ?? "";
  const url = Deno.env.get("SUPABASE_URL")!;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

  // Client scoped to the caller's own JWT — used only to confirm identity.
  const callerClient = createClient(url, anonKey, { global: { headers: { Authorization: authHeader } } });
  const { data: callerAuth, error: callerErr } = await callerClient.auth.getUser();
  if (callerErr || !callerAuth?.user) {
    return new Response(JSON.stringify({ error: "Not authenticated" }), { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }

  // Service-role client — used for the admin-role check (bypasses RLS so
  // this is reliable regardless of policy shape) and for the actual deletion.
  const admin = createClient(url, serviceKey);
  const { data: callerRow, error: callerRowErr } = await admin
    .from("app_users")
    .select("role, admin_type")
    .eq("id", callerAuth.user.id)
    .maybeSingle();
  if (callerRowErr || !callerRow || callerRow.role !== "admin") {
    return new Response(JSON.stringify({ error: "Forbidden: admin only" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }

  let body: { uuid?: string; confirm?: boolean };
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }
  const { uuid, confirm } = body;
  if (!uuid) {
    return new Response(JSON.stringify({ error: "uuid is required" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }
  if (confirm !== true) {
    return new Response(JSON.stringify({ error: "confirm must be true — this permanently deletes the account" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }
  if (uuid === callerAuth.user.id) {
    return new Response(JSON.stringify({ error: "You cannot delete your own account" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }

  const { data: targetRow, error: targetRowErr } = await admin
    .from("app_users")
    .select("role, admin_type")
    .eq("id", uuid)
    .maybeSingle();
  if (targetRowErr) return response(400, { error: "Could not verify the target account." });
  if (!targetRow) {
    const cleanup = await removeStudentFiles(admin, uuid);
    if (!cleanup.ok) return pendingFilesResponse();
    if (cleanup.found) return response(200, { ok: true });
    return response(404, { error: "User not found" });
  }
  // Deleting an internal admin/coordinator is further restricted to
  // super_admin callers — same restriction admin-create-user applies when
  // CREATING one, for the same reason (a regular admin/coordinator
  // shouldn't be able to remove a super_admin, including themselves-adjacent
  // accounts, out from under the organization).
  if (targetRow.role === "admin" && callerRow.admin_type !== "super_admin") {
    return new Response(JSON.stringify({ error: "Forbidden: only Super Admin can delete internal admin/coordinator accounts" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }

  const { error: deleteErr } = await admin.auth.admin.deleteUser(uuid);
  if (deleteErr) {
    return new Response(JSON.stringify({ error: deleteErr.message }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }

  if (targetRow.role === "student") {
    const cleanup = await removeStudentFiles(admin, uuid);
    if (!cleanup.ok) return pendingFilesResponse();
  }
  return response(200, { ok: true });
});
