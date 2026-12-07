<?php

use App\Jobs\Record;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Redis;

// Pushes a numbered job a second. A push that fails is logged and its number skipped,
// so the numbers missing from `processed` are the jobs lost after being pushed.
Artisan::command('demo:produce', function () {
    while (true) {
        try {
            $n = Redis::incr('demo:n');
            Record::dispatch($n, microtime(true));
            $this->line(date('c')." pushed $n");
        } catch (\Throwable $e) {
            $this->error(date('c').' could not push: '.$e->getMessage());
        }
        sleep(1);
    }
});
