"use client";

import dynamic from "next/dynamic";
import { Dialog, DialogTrigger, DialogContent, DialogHeader, DialogTitle } from "../ui/dialog";

const ScraperLogViewer = dynamic(() => import("./scraper-log-viewer"), {
  loading: () => <div>Loading...</div>,
});

import { useState, useEffect, useCallback } from "react";
import { ScraperClientService } from "@/lib/services/scraper-client-service";
import { CheckIcon, XIcon, LoaderIcon, ClockIcon, StopCircle } from "lucide-react";
import { Button } from "../ui/button";

const successfulStatuses = ['success', 'completed'];
const terminalStatuses = [...successfulStatuses, 'failed', 'stopped', 'cancelled', 'partial'];

interface ScraperRunProgressProps {
  scraperId: string;
  runId: string;
  onStatus?: (status: string) => void;
  onComplete?: (success: boolean, productCount: number, errorMessage: string | null) => void;
}

export default function ScraperRunProgress({
  scraperId,
  runId,
  onComplete,
  onStatus,
}: ScraperRunProgressProps) {
  const [progress, setProgress] = useState<{
    status: string;
    productCount: number;
    currentBatch: number;
    totalBatches: number | null;
    currentPhase?: number;
    elapsedTime: number;
    errorMessage: string | null;
    errorDetails: string | null;
    progressMessages: string[];
    isComplete: boolean;
  } | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [isStopping, setIsStopping] = useState<boolean>(false); // Track if we're in the process of stopping

  // Format elapsed time as mm:ss
  const formatTime = (ms: number) => {
    const seconds = Math.floor(ms / 1000);
    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = seconds % 60;
    return `${minutes}:${remainingSeconds.toString().padStart(2, '0')}`;
  };

  // Determine the current phase of the scraper
  const determinePhase = useCallback((statusData = progress) => {
    if (!statusData) return { phase: 'initializing', phaseText: 'Initializing...' };

    if (statusData.isComplete) {
      return {
        phase: statusData.status,
        phaseText: statusData.status
      };
    }

    if (statusData.status === 'pending') {
      return { phase: 'pending', phaseText: 'Waiting for an available worker' };
    }
    // Check if we're in the URL collection phase or product processing phase
    if (statusData.status === 'running') {
      // If we have explicit phase information from the API, use it
      if (statusData.currentPhase) {
        if (statusData.currentPhase === 1) {
          return { phase: 'collecting-urls', phaseText: 'Phase 1: Collecting URLs...' };
        } else if (statusData.currentPhase === 2) {
          return { phase: 'processing-products', phaseText: `Phase 2: Processing products...` };
        }
      }

      // Fallback to the old logic if no explicit phase information
      // If we have products but no or few URLs processed, we're likely in URL collection phase
      if (statusData.currentBatch === 0 || (statusData.currentBatch < 3 && statusData.productCount === 0)) {
        return { phase: 'collecting-urls', phaseText: 'Collecting URLs...' };
      }

      // If we have URLs processed and products, we're in the processing phase
      if (statusData.currentBatch > 0 || statusData.productCount > 0) {
        return { phase: 'processing-products', phaseText: 'Processing products...' };
      }

      // Default running state
      return { phase: 'running', phaseText: 'Running...' };
    }

    // Default to the status as the phase
    return { phase: statusData.status, phaseText: statusData.status };
  }, [progress]);

  // One self-scheduling poll per run. Updating progress must never restart the
  // effect immediately, or it creates an unbounded request loop.
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;

    async function poll() {
      try {
        const status = await ScraperClientService.getScraperRunStatus(scraperId, runId);
        if (disposed) return;
        const isComplete = status.isComplete || terminalStatuses.includes(status.status);
        setError(null);
        setProgress({ ...status, isComplete });
        onStatus?.(status.status);
        failures = 0;
        if (isComplete) {
          const success = successfulStatuses.includes(status.status);
          onComplete?.(success, status.productCount, status.errorMessage);
          return;
        }
        timer = setTimeout(poll, status.status === 'pending' ? 5000 : 30000);
      } catch {
        if (disposed) return;
        failures++;
        if (failures >= 3) setError('Could not confirm scraper status. Retrying in the background.');
        timer = setTimeout(poll, Math.min(60000, failures * 15000));
      }
    }

    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [scraperId, runId, onStatus, onComplete, retry]);

  function handleManualRetry() {
    setError(null);
    setRetry(previous => previous + 1);
  }

  // Add stop scraper functionality
  const handleStopScraper = useCallback(async () => {
    if (!progress || progress.isComplete || isStopping) return;

    try {
      setIsStopping(true);
      console.log(`Stopping scraper run ${runId}`);

      const result = await ScraperClientService.stopScraperRun(scraperId, runId);
      console.log(`Stop request result:`, result);

      // Update the progress status locally to show stopping state
      // This gives immediate feedback while we wait for the next status poll
      setProgress(prev => {
        if (!prev) return prev;
        return {
          ...prev,
          status: 'stopping',
        };
      });

      // Fetch status immediately to get the updated state
      setRetry(previous => previous + 1);
    } catch (error) {
      console.error("Error stopping scraper:", error);
      setError("Failed to stop scraper. Please try again.");
    } finally {
      setIsStopping(false);
    }
  }, [scraperId, runId, progress, isStopping]);

  if (error) {
    return (
      <div className="p-4 rounded-md bg-red-50">
        <div className="flex">
          <div className="flex-shrink-0">
            <XIcon className="h-5 w-5 text-red-400" />
          </div>
          <div className="ml-3 flex-grow">
            <h3 className="text-sm font-medium text-red-800">Connection Issue</h3>
            <div className="mt-2 text-sm text-red-700">
              <p>{error}</p>
            </div>
            <div className="mt-4">
              <button
                onClick={handleManualRetry}
                className="inline-flex items-center rounded-md border border-transparent bg-red-100 px-4 py-2 text-sm font-medium text-red-700 hover:bg-red-200 focus:outline-none focus:ring-2 focus:ring-red-500 focus:ring-offset-2"
              >
                Retry Connection
              </button>
              <span className="ml-3 text-xs text-gray-500">
                Closing the page does not stop a queued or running scraper.
              </span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!progress) {
    return (
      <div className="flex items-center justify-center p-6">
        <LoaderIcon className="h-8 w-8 animate-spin text-indigo-600" />
        <span className="ml-3 text-sm text-gray-500">Connecting to scraper...</span>
      </div>
    );
  }

  // A page can yield no prices or several variants. Only the worker's
  // counters describe how far the current stage has progressed.
  const { currentBatch, totalBatches, currentPhase, status, isComplete } = progress;
  const { phase, phaseText } = determinePhase();
  const success = successfulStatuses.includes(status);
  const hasCounts = totalBatches !== null && Number.isSafeInteger(totalBatches) && totalBatches > 0 &&
    Number.isSafeInteger(currentBatch) && currentBatch >= 0 && currentBatch <= totalBatches;
  const stageFinished = hasCounts && currentBatch === totalBatches;
  // Some scrapers report only every tenth page. Keep their last reported
  // count separate from the final run status without inventing a final count.
  const progressPercent = success && stageFinished ? 100
    : !isComplete && phase === 'processing-products' && hasCounts && !stageFinished
      ? Math.floor(100 * currentBatch / totalBatches)
      : null;
  const counterLabel = isComplete && !stageFinished ? 'Last reported progress'
    : currentPhase === 2 ? 'Pages or items processed' : 'Reported progress';

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center">
          {isComplete ? (
            success ? (
              <CheckIcon className="h-5 w-5 text-green-500 mr-2" />
            ) : (
              <XIcon className="h-5 w-5 text-red-500 mr-2" />
            )
          ) : (
            <LoaderIcon className="h-5 w-5 animate-spin text-indigo-600 mr-2" />
          )}
          <div>
            <span className="font-medium block">
              {isComplete
                ? success ? 'Scrape completed successfully'
                  : status === 'stopped' ? 'Scrape stopped'
                  : status === 'cancelled' ? 'Scrape cancelled'
                  : status === 'partial' ? 'Scrape partially completed' : 'Scrape failed'
                : status === 'pending' ? 'Scrape queued' : 'Scraping in progress...'}
            </span>
            {!progress.isComplete && (
              <span className="text-sm text-gray-600 block">
                {stageFinished && phase === 'processing-products' ? 'Waiting for the final result...' : phaseText}
              </span>
            )}
          </div>
        </div>
        <div className="flex items-center text-sm text-gray-500">
          <ClockIcon className="h-4 w-4 mr-1" />
          <span>{formatTime(progress.elapsedTime)}</span>
        </div>
      </div>

      {progressPercent !== null && (
        <div className="space-y-2">
          <div className="flex justify-between text-sm">
            <span>{success ? 'Completed' : 'Processing progress'}</span>
            <span>{progressPercent}%</span>
          </div>
          <div role="progressbar" aria-label="Scrape progress" aria-valuenow={progressPercent}
            className="w-full bg-gray-200 rounded-full h-2.5">
            <div className="h-2.5 rounded-full bg-indigo-600" style={{ width: `${progressPercent}%` }} />
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 gap-4 text-sm">
        <div>
          <span className="text-gray-500">Products found:</span>
          <span className="ml-2 font-medium">{progress.productCount}</span>
        </div>
        {hasCounts && (
          <div>
            <span className="text-gray-500">{counterLabel}:</span>
            <span className="ml-2 font-medium">{currentBatch} of {totalBatches}</span>
          </div>
        )}
        <div>
          <span className="text-gray-500">Elapsed time:</span>
          <span className="ml-2 font-medium">{formatTime(progress.elapsedTime)}</span>
        </div>
        <div>
          <span className="text-gray-500">Status:</span>
          <span className="ml-2 font-medium capitalize">{progress.status}</span>
        </div>

        {/* Add a progress rate indicator */}
        {progress.productCount > 0 && progress.elapsedTime > 0 && (
          <div className="col-span-2">
            <span className="text-gray-500">Rate:</span>
            <span className="ml-2 font-medium">
              {(progress.productCount / (progress.elapsedTime / 1000)).toFixed(2)} products/second
            </span>
          </div>
        )}
      </div>

      {/* Phase information - more prominent */}
      {status === 'running' && phase === 'collecting-urls' && (
        <div className="mt-4 p-3 bg-blue-100 text-blue-800 rounded-md border border-blue-200 shadow-sm">
          <h4 className="font-semibold text-sm mb-1">URL Collection Phase</h4>
          <p className="text-sm">The scraper is gathering all product URLs from the website. This phase may take a few minutes depending on the site size.</p>
        </div>
      )}

      {status === 'running' && phase === 'processing-products' && (
        <div className="mt-4 p-3 bg-indigo-100 text-indigo-800 rounded-md border border-indigo-200 shadow-sm">
          <h4 className="font-semibold text-sm mb-1">Product Processing Phase</h4>
          <p className="text-sm">Each page can yield zero or more products. The progress count tracks the work reported by the scraper.</p>
        </div>
      )}

      {!isComplete && (
        <p className="mt-4 text-xs text-gray-500">Closing this page does not stop a queued or running scraper.</p>
      )}

      {progress.progressMessages.length > 0 && (
        <div className="mt-4">
          <h4 className="text-sm font-medium text-gray-700 mb-2">Recent activity:</h4>
          <div className="bg-gray-50 p-3 rounded-md text-xs font-mono overflow-y-auto max-h-48 border border-gray-200">
            {progress.progressMessages.map((message, index) => {
              // Highlight URLs in the message
              const isUrl = message.includes('http://') || message.includes('https://');
              const isProcessing = message.includes('Bearbetar') || message.includes('Processing');
              const isSuccess = message.includes('Framgångsrikt') || message.includes('Successfully');

              let className = "mb-1 py-1 px-2 rounded";
              if (isUrl) className += " text-blue-600";
              if (isProcessing) className += " bg-blue-50";
              if (isSuccess) className += " bg-green-50 text-green-700";

              return (
                <div key={index} className={className}>
                  {message}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {progress.status !== 'stopped' && progress.errorMessage && (
        <div className={`p-3 rounded-md ${progress.errorMessage.startsWith('INFO:') ? 'bg-blue-50' : 'bg-red-50'}`}>
          <div className="flex">
            <div className="flex-shrink-0">
              {progress.errorMessage.startsWith('INFO:') ? (
                <svg className="h-5 w-5 text-blue-400" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z" clipRule="evenodd" />
                </svg>
              ) : (
                <XIcon className="h-5 w-5 text-red-400" />
              )}
            </div>
            <div className="ml-3 w-full">
              <h3 className={`text-sm font-medium ${progress.errorMessage.startsWith('INFO:') ? 'text-blue-800' : 'text-red-800'}`}>
                {progress.errorMessage.startsWith('INFO:') ? 'Information' : 'Error'}
              </h3>
              <div className={`mt-1 text-sm ${progress.errorMessage.startsWith('INFO:') ? 'text-blue-700' : 'text-red-700'}`}>
                <p>{progress.errorMessage.startsWith('INFO:') ? progress.errorMessage.substring(5).trim() : progress.errorMessage}</p>
              </div>

              {/* Show error details if available */}
              {progress.errorDetails && (
                <div className="mt-3">
                  <h4 className="text-sm font-medium text-red-800">Error Details</h4>
                  <div className="mt-1 bg-red-100 p-3 rounded-md text-xs font-mono overflow-y-auto max-h-48 border border-red-200">
                    {/* Try to parse the error details as JSON for better display */}
                    {(() => {
                      try {
                        // Check if it's a JSON string
                        if (progress.errorDetails.trim().startsWith('{')) {
                          const errorObj = JSON.parse(progress.errorDetails);
                          return (
                            <div>
                              {errorObj.exitCode !== undefined && (
                                <div className="mb-2">Exit Code: {errorObj.exitCode}</div>
                              )}

                              {errorObj.scriptErrors && errorObj.scriptErrors.length > 0 && (
                                <div className="mb-2">
                                  <div className="font-semibold">Script Errors:</div>
                                  <ul className="list-disc pl-4">
                                    {errorObj.scriptErrors.map((err: string, i: number) => (
                                      <li key={i} className="mb-1">{err}</li>
                                    ))}
                                  </ul>
                                </div>
                              )}

                              {errorObj.stderr && errorObj.stderr.length > 0 && (
                                <div className="mb-2">
                                  <div className="font-semibold">Stderr Output:</div>
                                  <div className="whitespace-pre-wrap">
                                    {errorObj.stderr.slice(0, 10).map((line: string, i: number) => (
                                      <div key={i} className="mb-1">{line}</div>
                                    ))}
                                    {errorObj.stderr.length > 10 && (
                                      <div className="text-red-600">...and {errorObj.stderr.length - 10} more lines</div>
                                    )}
                                  </div>
                                </div>
                              )}

                              {errorObj.command && (
                                <div className="mb-2">
                                  <div className="font-semibold">Command:</div>
                                  <div className="whitespace-pre-wrap">{errorObj.command}</div>
                                </div>
                              )}
                            </div>
                          );
                        }

                        // If not JSON, display as plain text
                        return <pre className="whitespace-pre-wrap">{progress.errorDetails}</pre>;
                      } catch (_e) {
                        // If JSON parsing fails, display as plain text
                        return <pre className="whitespace-pre-wrap">{progress.errorDetails}</pre>;
                      }
                    })()}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
      <div className="flex space-x-3 mt-4">
        {/* Stop button - only show when scraper is running */}
        {progress && !progress.isComplete && ['running', 'pending', 'initializing'].includes(progress.status) && (
          <Button
            variant="destructive"
            onClick={handleStopScraper}
            disabled={isStopping}
            className="flex items-center"
          >
            <StopCircle className="h-4 w-4 mr-2" />
            {isStopping ? 'Stopping...' : 'Stop Scraper'}
          </Button>
        )}

        {/* Show stopping state */}
        {progress && !progress.isComplete && progress.status === 'stopping' && (
          <Button
            variant="outline"
            disabled={true}
            className="flex items-center"
          >
            <LoaderIcon className="h-4 w-4 mr-2 animate-spin" />
            Stopping...
          </Button>
        )}

        <Dialog>
          <DialogTrigger asChild>
            <button
              type="button"
              className="inline-flex items-center rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 shadow-sm hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2"
            >
              View Logs
            </button>
          </DialogTrigger>
        <DialogContent className="max-w-4xl">
          <DialogHeader>
            <DialogTitle>Scraper Logs</DialogTitle>
          </DialogHeader>
          <div className="mt-4 max-h-[70vh] overflow-y-auto">
            <ScraperLogViewer scraperRunId={runId} />
          </div>
        </DialogContent>
        </Dialog>
      </div>
    </div>
  );
}