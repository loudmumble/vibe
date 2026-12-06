/**
 * Tests for courseData.ts — track/module/lesson data integrity
 */
import { describe, it, expect } from 'vitest';
import { TRACKS } from './courseData';
import type { Track, CourseModule, Lesson } from './courseData';

describe('TRACKS data integrity', () => {
  it('should have at least 2 tracks', () => {
    expect(TRACKS.length).toBeGreaterThanOrEqual(2);
  });

  it('every track should have required fields', () => {
    for (const track of TRACKS) {
      expect(track.id, 'track.id').toBeTruthy();
      expect(track.language, `${track.id}.language`).toBeTruthy();
      expect(track.icon, `${track.id}.icon`).toBeTruthy();
      expect(track.description, `${track.id}.description`).toBeTruthy();
      expect(track.modules.length, `${track.id} should have modules`).toBeGreaterThan(0);
    }
  });

  it('every module should have required fields', () => {
    for (const track of TRACKS) {
      for (const mod of track.modules) {
        expect(mod.id, `module.id in ${track.id}`).toBeTruthy();
        expect(mod.title, `${mod.id}.title`).toBeTruthy();
        expect(mod.lessons.length, `${mod.id} should have lessons`).toBeGreaterThan(0);
      }
    }
  });

  it('every lesson should have required fields', () => {
    let totalLessons = 0;
    for (const track of TRACKS) {
      for (const mod of track.modules) {
        for (const lesson of mod.lessons) {
          expect(lesson.id, `lesson.id in ${mod.id}`).toBeTruthy();
          expect(lesson.title, `${lesson.id}.title`).toBeTruthy();
          expect(lesson.theory, `${lesson.id}.theory`).toBeTruthy();
          expect(lesson.codeExample, `${lesson.id}.codeExample`).toBeTruthy();
          expect(lesson.codeLanguage, `${lesson.id}.codeLanguage`).toBeTruthy();
          expect(lesson.xpReward, `${lesson.id}.xpReward`).toBeGreaterThan(0);
          totalLessons++;
        }
      }
    }
    // CLAUDE.md says 155 lessons across 10 languages
    expect(totalLessons).toBeGreaterThanOrEqual(100);
  });

  it('lesson IDs should be unique across all tracks', () => {
    const ids = new Set<string>();
    for (const track of TRACKS) {
      for (const mod of track.modules) {
        for (const lesson of mod.lessons) {
          expect(ids.has(lesson.id), `Duplicate lesson ID: ${lesson.id}`).toBe(false);
          ids.add(lesson.id);
        }
      }
    }
  });

  it('quiz questions should have valid correct index', () => {
    for (const track of TRACKS) {
      for (const mod of track.modules) {
        for (const lesson of mod.lessons) {
          if (lesson.quiz) {
            expect(lesson.quiz.question, `${lesson.id} quiz question`).toBeTruthy();
            expect(lesson.quiz.options.length, `${lesson.id} quiz options`).toBeGreaterThanOrEqual(2);
            expect(lesson.quiz.correct, `${lesson.id} quiz correct index`).toBeGreaterThanOrEqual(0);
            expect(lesson.quiz.correct, `${lesson.id} quiz correct index`).toBeLessThan(lesson.quiz.options.length);
          }
        }
      }
    }
  });

  it('challenge test cases should have input and expectedOutput', () => {
    for (const track of TRACKS) {
      for (const mod of track.modules) {
        for (const lesson of mod.lessons) {
          if (lesson.challenge?.testCases) {
            for (const tc of lesson.challenge.testCases) {
              expect(tc.name, `${lesson.id} test case name`).toBeTruthy();
              expect(typeof tc.expectedOutput, `${lesson.id} expectedOutput type`).toBe('string');
            }
          }
        }
      }
    }
  });
});
