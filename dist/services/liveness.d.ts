/** Only a host integration with verified executor identity and termination may supply this adapter. */
export interface ExecutorLivenessAdapter {
    identify(context: {
        sessionId: string;
        taskId: string;
        runId: string;
    }): string | undefined;
    observe(identity: string): 'alive' | 'terminated' | 'unknown';
}
