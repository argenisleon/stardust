<?php

namespace App\Jobs;

use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Queue\Queueable;
use Illuminate\Support\Facades\DB;

/** Writes when it was pushed and when it ran, so a test can count lost and late jobs. */
class Record implements ShouldQueue
{
    use Queueable;

    /** Seconds between attempts while MySQL is away. */
    public int $backoff = 2;

    public function __construct(public int $n, public float $pushedAt) {}

    public function retryUntil(): \DateTimeInterface
    {
        return now()->addMinutes(30);
    }

    public function handle(): void
    {
        DB::table('processed')->insertOrIgnore([
            'n' => $this->n,
            'pushed_at' => $this->pushedAt,
            'done_at' => microtime(true),
            'attempts' => $this->attempts(),
        ]);
    }
}
