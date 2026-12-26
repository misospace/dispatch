import { prisma } from "@/lib/prisma";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { BOARD_COLUMNS, STATUS_LABELS } from "@/types";
import type { IssueWithRepo } from "@/types";
import {
  applyExcludedLabelExclusion,
  applyRenovateIssueExclusion,
  buildVisibleIssueWhere,
} from "@/lib/issue-filters";
import { getProjectIssueStatus, groupIssuesByProject } from "@/lib/projects";
import { withNormalizedReleaseSignal } from "@/lib/groomer/plan";

export const dynamic = "force-dynamic";

const PROJECTS_GRID_COLUMNS: Record<number, string> = {
  4: "xl:grid-cols-4",
  5: "xl:grid-cols-5",
  6: "xl:grid-cols-6",
  7: "xl:grid-cols-7",
  8: "xl:grid-cols-8",
};

const projectsGridColumns =
  PROJECTS_GRID_COLUMNS[BOARD_COLUMNS.length] ?? "xl:grid-cols-6";

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

async function getProjects() {
  // Fetch open issues + recently closed Done issues (within retention window)
  // to match Board page retention semantics.
  const where: Record<string, unknown> = { repository: { enabled: true } };
  buildVisibleIssueWhere(where);
  applyRenovateIssueExclusion(where);
  // #1604: a kept row (the sync prune is blocked by dependent work) still
  // carries its operator-excluded label, so every reader must filter it —
  // as the board page and /api/issues do.
  applyExcludedLabelExclusion(where);

  const issues = await prisma.issue.findMany({
    where,
    include: { repository: true },
  });

  // #1487: the projects page serializes raw issue rows, so a cleared
  // release-signal tombstone is normalized back to null — the projection's
  // third persisted shape never reaches a row consumer.
  const normalized = issues.map((issue) => withNormalizedReleaseSignal(issue));

  return {
    projects: groupIssuesByProject(normalized),
    issueCount: normalized.length,
  };
}

export default async function ProjectsPage(_props: PageProps) {
  const { projects } = await getProjects();

  if (projects.length === 0) {
    return (
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-bold">Projects</h1>
          <p className="text-muted-foreground">Group synced issues by repository</p>
        </div>
        <Card>
          <CardContent className="py-8 text-center text-muted-foreground">
            No issues have been synced yet. Use Sync Issues on the Board to import GitHub issues first.
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Projects</h1>
        <p className="text-muted-foreground">Group synced issues by repository</p>
      </div>

      <div className="grid gap-6">
        {projects.map((project) => (
          <Card key={project.key}>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                {project.name}
                <Badge variant="secondary">{project.issues.length} issues</Badge>
              </CardTitle>
            </CardHeader>
            <CardContent>
              {/* Stacks on small screens, then fits every column on screen at once.
                  Fractional grid tracks distribute available width instead of
                  pinning columns to a fixed 18rem. The track count is derived
                  from BOARD_COLUMNS so adding a column re-fits rather than
                  wrapping onto a second row. overflow-x-auto stays as a fallback
                  for viewports too narrow for the tracks to hold their min width. */}
              <div className="overflow-x-auto pb-2">
                <div
                  className={`grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 ${projectsGridColumns}`}
                >
                  {BOARD_COLUMNS.map((column) => {
                    const statusIssues = project.issues.filter(
                      (i: IssueWithRepo) => getProjectIssueStatus(i) === column.id
                    );
                    return (
                      <div key={column.id} className="space-y-2">
                        <h4 className="text-sm font-medium text-muted-foreground">
                          {column.title}
                        </h4>
                        {statusIssues.length === 0 ? (
                          <p className="text-xs text-muted-foreground">No issues</p>
                        ) : (
                          <div className="space-y-1">
                            {statusIssues.map((issue: IssueWithRepo) => (
                              <a
                                key={issue.id}
                                href={issue.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="block text-sm p-2 rounded bg-muted hover:bg-muted/80"
                              >
                                <span className="font-mono text-xs text-muted-foreground">
                                  #{issue.number}
                                </span>{" "}
                                {issue.title}
                              </a>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  );
}
