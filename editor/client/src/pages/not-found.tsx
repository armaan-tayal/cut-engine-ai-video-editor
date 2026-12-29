import { Button } from "@/components/ui/button";

export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-4 px-5 py-10">
      <h1 className="text-xl font-semibold" data-testid="text-not-found">
        This page does not exist
      </h1>
      <p className="text-muted-foreground">The address may be mistyped, or the link may be old.</p>
      <div>
        <Button variant="outline" className="max-md:min-h-11" asChild>
          <a href="#/" data-testid="link-all-projects">
            All projects
          </a>
        </Button>
      </div>
    </main>
  );
}
