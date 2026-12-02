import { ChangeDetectionStrategy, Component, DestroyRef, inject, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { NavigationError, Router, RouterOutlet } from '@angular/router';
import { environment } from '../environments/environment';
import { isFirebaseConfigured } from '../environments/firebase-config';
import { AppHeader } from './shared/app-header';
import { AppIcon } from './shared/icon';

const AUTO_RELOAD_KEY = 'palmqueue.autoReloadAt';

/** True if we already reloaded by ourselves in the last 30 seconds (so we never loop). */
function reloadedRecently(): boolean {
  try {
    const last = Number(sessionStorage.getItem(AUTO_RELOAD_KEY) ?? 0);
    if (Date.now() - last < 30_000) return true;
    sessionStorage.setItem(AUTO_RELOAD_KEY, String(Date.now()));
    return false;
  } catch {
    // Storage blocked: do not risk a reload loop, show the card instead.
    return true;
  }
}

/** Root: shows the page, or a friendly card if Firebase is not set up or a page fails to load. */
@Component({
  selector: 'app-root',
  imports: [AppHeader, AppIcon, MatButtonModule, RouterOutlet],
  template: `
    @if (!configured) {
      <div class="tq-page">
        <app-header />
        <div class="tq-card tq-state" role="alert">
          <app-icon class="tq-big-icon" name="alert" />
          <h2>Not connected to Firebase yet</h2>
          <p>
            The queue is not switched on yet. Please check back soon, or let the organiser know.
          </p>
        </div>
      </div>
    } @else if (loadFailed()) {
      <div class="tq-page">
        <app-header />
        <div class="tq-card tq-state error" role="alert">
          <app-icon class="tq-big-icon" name="alert" />
          <h2>This page could not load</h2>
          <p>Check your internet connection and reload the page.</p>
          <button mat-flat-button type="button" (click)="reload()">Reload</button>
        </div>
      </div>
    } @else {
      <router-outlet />
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App {
  /** The dev build always works (it uses the emulators); the live build needs the real config. */
  protected readonly configured = environment.useEmulators || isFirebaseConfigured;
  protected readonly loadFailed = signal(false);

  constructor() {
    const sub = inject(Router).events.subscribe((event) => {
      if (event instanceof NavigationError) {
        // Usually this means a new version was published while this page was open, so the
        // old page files are gone. Reload once by itself (a guest's spot is saved on the
        // server, so nothing is lost); only show the card if that did not help.
        if (!reloadedRecently()) {
          // Reload straight onto the screen that was being opened, not the previous one.
          history.replaceState(null, '', `${location.pathname}${location.search}#${event.url}`);
          location.reload();
        } else {
          this.loadFailed.set(true);
        }
      }
    });
    inject(DestroyRef).onDestroy(() => sub.unsubscribe());
  }

  protected reload(): void {
    location.reload();
  }
}
