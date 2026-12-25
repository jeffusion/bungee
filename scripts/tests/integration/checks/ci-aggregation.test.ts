import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

function workflow(name: string) {
  return Bun.YAML.parse(readFileSync(new URL(`../../../../.github/workflows/${name}.yml`, import.meta.url), 'utf8')) as any;
}

test('PR checks use one Linux job and gate every Docker step on the selected paths', () => {
  const ci = workflow('ci');
  expect(ci.on).toEqual({ pull_request: { branches: ['main'] } });
  expect(Object.keys(ci.jobs)).toEqual(['test']);
  expect(ci.jobs.test['runs-on']).toBe('ubuntu-24.04');
  const dockerSteps = ci.jobs.test.steps.filter((step: any) => step.uses?.startsWith('docker/') || step.run?.includes('docker run') || step.run?.includes('docker-interrupted-publication'));
  expect(dockerSteps).toHaveLength(4);
  for (const step of dockerSteps) expect(step.if).toBe("steps.plan.outputs.docker == 'true'");
});

test('manual publishing requires full validation on both platforms and the container check', () => {
  const release = workflow('release');
  expect(release.on).toEqual({ workflow_dispatch: {} });
  expect(release.permissions).toEqual({ contents: 'read' });
  expect(release.jobs.verify.strategy.matrix.os).toEqual(['ubuntu-latest', 'macos-latest']);
  for (const name of ['verify', 'docker']) {
    const job = release.jobs[name];
    expect(job.needs).toBeUndefined();
    expect(job.environment).toBeUndefined();
    expect(job.permissions).toBeUndefined();
    expect(job.steps[0].run).toBe('test "$GITHUB_REF" = refs/heads/main');
    expect(job.steps[1].with.ref).toBe('${{ github.sha }}');
    expect(job.steps.some((step: any) => step.uses?.includes('create-github-app-token') || step.run?.includes('semantic-release'))).toBe(false);
  }
  const steps = release.jobs.verify.steps;
  expect(steps.find((step: any) => step.name === 'Build full test plan').run).toContain('--committed --full');
  for (const phase of ['unit', 'integration']) {
    const execution = steps.find((step: any) => step.run?.includes(`--phase ${phase}`));
    expect(execution.run).toContain('--record');
    expect(execution.if).toBeUndefined();
  }
  expect(release.jobs.release.needs).toEqual(['verify', 'docker']);
  expect(release.jobs.release.if).toBe("needs.verify.result == 'success' && needs.docker.result == 'success'");
  expect(release.jobs.release.environment).toBe('release');
  expect(release.jobs.release.steps[1].with.ref).toBe('${{ github.sha }}');
  for (const name of ['publish-docker', 'publish-binaries']) {
    const job = release.jobs[name];
    expect(job.needs).toBe('release');
    expect(job.if).toContain('!cancelled()');
    expect(job.if).toContain("needs.release.result == 'success'");
    expect(job.if).toContain("needs.release.outputs.published == 'true'");
  }
});
