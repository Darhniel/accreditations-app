/**
 * Organizer recipes: the data-driven contract between the app and each
 * organizer's API.
 *
 * - `types`      the recipe and profile shapes
 * - `schema`     runtime validation for bundled, cached, and remote recipes
 * - `bundled`    offline copies for every supported organizer
 * - `strategies` pure decisions (pagination, lookup, accreditation, mapping)
 * - `engine`     the single HTTP engine those strategies drive
 */

export * from './types';
export * from './errors';
export * from './schema';
export * from './bundled';
export * from './strategies';
export * from './engine';
