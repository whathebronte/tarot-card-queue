import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { ActivatedRoute, Router } from '@angular/router';
import { peopleText } from '../../services/queue-math';
import { QueueService } from '../../services/queue.service';
import { ScreenWake } from '../../shared/wake-lock';

/**
 * The table display: a full-screen QR code that guests scan to join the line.
 * It only shows public information (line size and whether sign-ups are open), so it needs no PIN.
 */
@Component({
  selector: 'app-table-display',
  imports: [MatButtonModule],
  template: `
    <main class="screen">
      <button mat-button type="button" class="back" (click)="back()">Back to reader</button>

      <div class="layout">
        <section class="tq-playing-card paper panel" [class.closed]="closed()">
          <img class="qr" src="join-qr.svg" alt="QR code to join the line" />
          @if (closed()) {
            <div class="banner" role="status">Sign-ups are&nbsp;paused</div>
          }
        </section>

        <section class="words">
          <p class="flourish" aria-hidden="true">palmqueue</p>
          <h1>Scan to join the line</h1>
          <p class="sub">for a palm reading</p>
          <p class="url">danilpalma.com/palm-queue</p>
          <p class="count" aria-live="polite">{{ countText() }}</p>
        </section>
      </div>

      <p class="note">Screen stays on while this page is open. Tap once if it dims.</p>
    </main>
  `,
  styleUrl: './table-display.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TableDisplay {
  private readonly queue = inject(QueueService);
  private readonly router = inject(Router);
  private readonly linkKey = inject(ActivatedRoute).snapshot.paramMap.get('linkKey') ?? '';
  private readonly wake = new ScreenWake();

  protected readonly closed = computed(() => this.queue.settingsLoaded() && !this.queue.settings().open);
  protected readonly countText = computed(() => {
    if (this.queue.error()) return 'Could not load the line. Check your connection.';
    if (!this.queue.loaded()) return 'Checking the line...';
    const n = this.queue.waitingCount();
    return n === 0 ? 'Nobody waiting, you could be next' : `${peopleText(n)} waiting`;
  });

  constructor() {
    this.wake.start();
    inject(DestroyRef).onDestroy(() => this.wake.stop());
  }

  protected back(): void {
    void this.router.navigate(['/reader', this.linkKey]);
  }
}
