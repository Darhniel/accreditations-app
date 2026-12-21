/**
 * Validates organizer recipe JSON against the app's schema.
 *
 * Run it on the JSON you are about to paste into `Organizer.recipe` (or on a
 * directory of recipe files) before shipping it:
 *
 *   npm run validate:recipe -- ./recipe.json
 *   npm run validate:recipe -- ./recipes/
 *
 * Exits 1 when any file is invalid, so it can gate CI.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { validateOrganizerRecipe } from '../src/services/organizerRecipes/schema';

const collectFiles = (targets: string[]): string[] => {
    const files: string[] = [];
    for (const target of targets) {
        if (statSync(target).isDirectory()) {
            for (const entry of readdirSync(target)) {
                if (entry.endsWith('.json')) files.push(join(target, entry));
            }
        } else {
            files.push(target);
        }
    }
    return files;
};

const main = (): number => {
    const targets = process.argv.slice(2);
    if (targets.length === 0) {
        console.error(
            'Usage: npm run validate:recipe -- <recipe.json|directory> [...]'
        );
        return 2;
    }

    let checked = 0;
    let failures = 0;

    for (const file of collectFiles(targets)) {
        checked += 1;

        let parsed: unknown;
        try {
            parsed = JSON.parse(readFileSync(file, 'utf8'));
        } catch (error) {
            failures += 1;
            console.error(
                `✗ ${file}: invalid JSON (${
                    error instanceof Error ? error.message : 'unknown error'
                })`
            );
            continue;
        }

        const result = validateOrganizerRecipe(parsed);
        if (result.valid) {
            console.log(`✓ ${file}`);
            continue;
        }

        failures += 1;
        console.error(`✗ ${file}`);
        for (const error of result.errors) console.error(`    - ${error}`);
    }

    console.log(`\n${checked - failures}/${checked} recipe file(s) valid.`);
    return failures === 0 ? 0 : 1;
};

process.exit(main());
