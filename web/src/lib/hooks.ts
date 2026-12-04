import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { useToast } from '../components/Toast';
import { api } from './api';
import { shortId } from './format';

/** Queues a run. `navigateToRun` jumps to the run page; otherwise a toast links to it. */
export function useStartRun({ navigateToRun = false } = {}) {
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  return useMutation({
    mutationFn: (pipelineId: string) => api.startRun(pipelineId),
    onSuccess: (run) => {
      void qc.invalidateQueries({ queryKey: ['pipelines'] });
      void qc.invalidateQueries({ queryKey: ['pipeline', run.pipelineId] });
      if (navigateToRun) navigate(`/runs/${run.id}`);
      else toast({ tone: 'info', message: `Queued ${run.pipelineName} (run ${shortId(run.id)})`, link: { to: `/runs/${run.id}`, label: 'View run' } });
    },
    onError: (e: Error) => toast({ tone: 'error', message: e.message }),
  });
}
