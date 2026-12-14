// "Build and deploy" from the UI: asks GitHub Actions to run the project's deploy workflow on its
// production branch. The workflow builds the image and hands it to Gust like a push would. The result
// goes into audit_events, where the page reads it.
import { auditEvents, db, projects } from '@gust/db';
import type { BuildJob } from '@gust/db/queue';
import { eq } from 'drizzle-orm';

import { dispatchDeployWorkflow } from './github';

export async function runBuildJob(job: BuildJob, log: (line: string) => void) {
  const target = `project:${job.slug}`;
  const [project] = await db
    .select({ repo: projects.githubRepo, branch: projects.productionBranch })
    .from(projects)
    .where(eq(projects.slug, job.slug));
  const done = (action: string, detail: Record<string, unknown>) =>
    db.insert(auditEvents).values({ actor: job.actor, action, target, detail });
  if (!project?.repo) return void (await done('build.failed', { error: 'The project has no GitHub repository.' }));
  try {
    const url = await dispatchDeployWorkflow(project.repo, project.branch);
    await done('build.started', { repo: project.repo, branch: project.branch, url });
    log(`build: workflow started for ${project.repo}@${project.branch}`);
  } catch (e) {
    const error = (e as Error).message;
    await done('build.failed', { repo: project.repo, branch: project.branch, error });
    log(`build: ${project.repo} not started: ${error}`);
  }
}
