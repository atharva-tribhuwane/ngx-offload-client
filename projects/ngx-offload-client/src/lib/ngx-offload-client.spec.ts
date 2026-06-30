import { ComponentFixture, TestBed } from '@angular/core/testing';

import { NgxOffloadClient } from './ngx-offload-client';

describe('NgxOffloadClient', () => {
  let component: NgxOffloadClient;
  let fixture: ComponentFixture<NgxOffloadClient>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [NgxOffloadClient],
    }).compileComponents();

    fixture = TestBed.createComponent(NgxOffloadClient);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });
});
