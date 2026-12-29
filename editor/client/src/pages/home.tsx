import { useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { Film, Pencil, Trash2, Upload } from "lucide-react";
import type { ProjectSummary } from "@shared/schema";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { IconButton } from "@/components/icon-button";
import { errorMessage, formatBytes, formatTime, timeAgo } from "@/lib/editor";
import { API_BASE, apiRequest, queryClient } from "@/lib/queryClient";
import { UploadFailure, uploadFile } from "@/lib/upload";
import { cn } from "@/lib/utils";

type UploadState = { file: File; sent: number; retrying: boolean; error?: string; resumable?: boolean };

export default function HomePage() {
  const [, navigate] = useLocation();
  const { data: projects, isError, refetch } = useQuery<ProjectSummary[]>({ queryKey: ["/api/projects"], staleTime: 0 });
  const [upload, setUpload] = useState<UploadState | null>(null);
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const [renaming, setRenaming] = useState<ProjectSummary | null>(null);
  const [deleting, setDeleting] = useState<ProjectSummary | null>(null);
  const abort = useRef<AbortController | null>(null);
  const uploading = !!upload && !upload.error;

  const start = async (file: File | undefined) => {
    if (!file || uploading) return;
    setError("");
    setUpload({ file, sent: 0, retrying: false });
    abort.current = new AbortController();
    try {
      const projectId = await uploadFile(file, abort.current.signal, (sent, retrying) => setUpload({ file, sent, retrying }));
      void queryClient.invalidateQueries({ queryKey: ["/api/projects"] });
      navigate(`/p/${projectId}`);
    } catch (e) {
      if ((e as Error).name === "AbortError") return setUpload(null);
      const failure = e instanceof UploadFailure ? e : new UploadFailure("The upload did not finish.", true);
      if (failure.resumable) setUpload((u) => u && { ...u, retrying: false, error: failure.message, resumable: true });
      else {
        setUpload(null);
        setError(failure.message);
      }
    }
  };

  const sample = useMutation({
    mutationFn: async () => (await (await apiRequest("POST", "/api/projects/sample")).json()) as ProjectSummary,
    onMutate: () => setError(""),
    onSuccess: (project) => {
      void queryClient.invalidateQueries({ queryKey: ["/api/projects"] });
      navigate(`/p/${project.id}`);
    },
    onError: (e) => setError(errorMessage(e, "The sample clip could not be created. Check that FFmpeg is installed.")),
  });
  const remove = useMutation({
    mutationFn: (id: string) => apiRequest("DELETE", `/api/projects/${id}`),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["/api/projects"] }),
    onError: () => setError("The project could not be deleted. Check that the server is running."),
  });
  const busy = uploading || sample.isPending;
  const percent = upload ? Math.floor((upload.sent / upload.file.size) * 100) : 0;

  return (
    <main className="mx-auto flex min-h-dvh max-w-4xl flex-col gap-8 px-5 py-10">
      <header className="space-y-2">
        <h1 className="text-xl font-semibold">Cut Engine</h1>
        <p className="max-w-prose text-muted-foreground">
          Edit video by its timeline or by its words. Uploads continue where they stopped, every edit is saved as it is
          made, and the original file is never changed.
        </p>
      </header>

      <section className="space-y-3" aria-label="Import a video">
        <label
          className={cn(
            "flex min-h-36 cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-input px-4 py-6 text-center transition-colors focus-within:ring-2 focus-within:ring-ring hover:border-primary",
            dragging && "border-primary bg-primary/10",
            busy && "pointer-events-none opacity-60",
          )}
          onDragOver={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            void start(event.dataTransfer.files[0]);
          }}
          data-testid="dropzone"
        >
          <Upload className="size-6 text-muted-foreground" aria-hidden="true" />
          <span className="font-medium">Drop a video here, or choose a file</span>
          <span className="text-sm text-muted-foreground">MP4, MOV, M4V, WebM or MKV</span>
          <input
            type="file"
            accept="video/*,.mkv"
            className="sr-only"
            disabled={busy}
            onChange={(event) => {
              void start(event.target.files?.[0]);
              event.target.value = "";
            }}
            data-testid="input-file"
          />
        </label>
        <div aria-live="polite" className="space-y-2 text-sm">
          {upload && (
            <div className="space-y-2 rounded-lg border bg-card p-3" data-testid="upload-status">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <p className="min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]" data-testid="status-import">
                  {upload.error
                    ? `${upload.file.name} stopped at ${percent}%`
                    : upload.sent >= upload.file.size
                      ? `Checking ${upload.file.name}`
                      : `${upload.retrying ? "Reconnecting" : "Uploading"} ${upload.file.name} · ${percent}% of ${formatBytes(upload.file.size)}`}
                </p>
                {upload.error && (
                  <Button size="sm" className="max-md:min-h-11" onClick={() => void start(upload.file)} data-testid="button-resume">
                    Resume
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11"
                  onClick={() => (upload.error ? setUpload(null) : abort.current?.abort())}
                  data-testid="button-cancel-upload"
                >
                  {upload.error ? "Dismiss" : "Cancel"}
                </Button>
              </div>
              <Progress className="h-1.5" value={percent} />
              {upload.error ? (
                <p className="text-destructive" role="alert" data-testid="text-upload-error">{upload.error}</p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  If the connection drops or you close this page, choose the same file again and it continues from here.
                </p>
              )}
            </div>
          )}
          {sample.isPending && <p data-testid="status-sample">Preparing the sample clip…</p>}
          {error && <p className="text-destructive" role="alert" data-testid="text-import-error">{error}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <Button variant="outline" className="max-md:min-h-11" disabled={busy} onClick={() => sample.mutate()} data-testid="button-sample">
            Try the sample conversation
          </Button>
          <p className="text-sm text-muted-foreground">46 seconds, two voices, five shots, with pauses and a retake to cut.</p>
        </div>
      </section>

      <section className="space-y-3" aria-labelledby="projects-heading">
        <h2 id="projects-heading" className="font-medium">Projects</h2>
        {isError ? (
          <div className="space-y-2 text-sm">
            <p className="text-destructive" role="alert">The project list could not be loaded. Check that the server is running.</p>
            <Button size="sm" variant="outline" onClick={() => void refetch()}>Try again</Button>
          </div>
        ) : !projects ? (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" aria-busy="true">
            {[0, 1, 2].map((i) => <div key={i} className="h-48 animate-pulse rounded-lg bg-muted" />)}
          </div>
        ) : !projects.length ? (
          <p className="rounded-lg border border-dashed px-4 py-8 text-center text-sm text-muted-foreground" data-testid="text-no-projects">
            No projects yet. Import a video or try the sample to make the first one.
          </p>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="list-projects">
            {projects.map((project) => (
              <li key={project.id} className="group relative overflow-hidden rounded-lg border bg-card focus-within:ring-2 focus-within:ring-ring hover:border-foreground/30" data-testid={`project-${project.id}`}>
                <Poster mediaId={project.mediaId} />
                <div className="flex items-start gap-1 p-3 pr-2">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    {/* The link is stretched over the whole card; the buttons sit above it. */}
                    <a href={`#/p/${project.id}`} className="block truncate font-medium outline-none after:absolute after:inset-0" title={project.name} data-testid={`link-project-${project.id}`}>
                      {project.name}
                    </a>
                    <p className="text-sm text-muted-foreground">
                      {formatTime(project.durationMs)} · {project.editCount} {project.editCount === 1 ? "edit" : "edits"} · {timeAgo(project.updatedAt)}
                    </p>
                  </div>
                  <div className="relative z-10 flex">
                    <IconButton label={`Rename ${project.name}`} onClick={() => setRenaming(project)} data-testid={`button-rename-${project.id}`}>
                      <Pencil />
                    </IconButton>
                    <IconButton label={`Delete ${project.name}`} onClick={() => setDeleting(project)} data-testid={`button-delete-${project.id}`}>
                      <Trash2 />
                    </IconButton>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {renaming && <RenameDialog project={renaming} onClose={() => setRenaming(null)} />}
      <AlertDialog open={!!deleting} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{deleting?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              The project, its edit history and the uploaded video are removed from this server. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="max-md:min-h-11">Keep it</AlertDialogCancel>
            <AlertDialogAction className="max-md:min-h-11" onClick={() => deleting && remove.mutate(deleting.id)} data-testid="button-confirm-delete">
              Delete project
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}

/** First frame of the video; a plain tile until the server has made it. */
function Poster({ mediaId }: { mediaId: string }) {
  const [missing, setMissing] = useState(false);
  return (
    <div className="flex aspect-video items-center justify-center bg-muted">
      {missing ? (
        <Film className="size-6 text-muted-foreground" aria-hidden="true" />
      ) : (
        <img src={`${API_BASE}/api/media/${mediaId}/poster`} alt="" loading="lazy" className="h-full w-full object-cover" onError={() => setMissing(true)} />
      )}
    </div>
  );
}

function RenameDialog({ project, onClose }: { project: ProjectSummary; onClose(): void }) {
  const [name, setName] = useState(project.name);
  const rename = useMutation({
    mutationFn: () => apiRequest("PATCH", `/api/projects/${project.id}`, { name }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["/api/projects"] });
      onClose();
    },
  });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim()) rename.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>Rename project</DialogTitle>
            <DialogDescription>The video file keeps its own name.</DialogDescription>
          </DialogHeader>
          <Input aria-label="Project name" value={name} maxLength={80} autoFocus className="max-md:min-h-11" onChange={(event) => setName(event.target.value)} data-testid="input-project-name" />
          {rename.isError && <p className="text-sm text-destructive" role="alert">The name could not be saved. Try again.</p>}
          <DialogFooter>
            <Button type="button" variant="outline" className="max-md:min-h-11" onClick={onClose}>Cancel</Button>
            <Button type="submit" className="max-md:min-h-11" disabled={!name.trim() || rename.isPending} data-testid="button-save-name">Save name</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
