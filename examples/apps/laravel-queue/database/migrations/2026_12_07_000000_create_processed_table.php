<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('processed', function (Blueprint $table) {
            $table->unsignedBigInteger('n')->primary();
            $table->double('pushed_at');
            $table->double('done_at');
            $table->unsignedInteger('attempts');
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('processed');
    }
};
