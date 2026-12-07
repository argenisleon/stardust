# A Laravel app that only runs a queue, to test stardust's Redis and MySQL with a real
# framework: `demo:produce` pushes a job a second, `queue:work` writes each one to MySQL.
FROM composer:2 AS build
WORKDIR /app
RUN composer create-project laravel/laravel . "^12.0" --no-dev --no-scripts --no-interaction --prefer-dist --ignore-platform-reqs \
 && composer require predis/predis --update-no-dev --no-scripts --no-interaction --ignore-platform-reqs
COPY app/ app/
COPY database/migrations/ database/migrations/
COPY routes/console.php routes/console.php
RUN composer dump-autoload --optimize --no-dev --no-scripts

FROM php:8.4-cli-alpine
RUN docker-php-ext-install pdo_mysql pcntl
COPY --from=build /app /app
WORKDIR /app
# Everything else comes from the cluster: DB_* and REDIS_* from stardust.
ENV APP_ENV=production LOG_CHANNEL=stderr DB_CONNECTION=mysql QUEUE_CONNECTION=redis \
    REDIS_CLIENT=predis CACHE_STORE=array SESSION_DRIVER=array
CMD ["php", "artisan", "queue:work", "--sleep=1"]
