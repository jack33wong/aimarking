import React from 'react';
import '@testing-library/jest-dom';
import { render, fireEvent, act } from '@testing-library/react';
import ImageViewer from './ImageViewer';

jest.mock('../../utils/engagementTracker', () => ({
  engagementTracker: {
    recordPageView: jest.fn(),
    recordQuestionNavigation: jest.fn(),
  },
}));

jest.mock('../../utils/pdfExportUtils', () => ({
  downloadMarkedSessionPdf: jest.fn(),
}));

describe('ImageViewer thumbnail click & scroll stability', () => {
  const images = Array.from({ length: 16 }, (_, i) => ({
    id: `img-${i}`,
    src: `data:image/jpeg;base64,page${i + 1}`,
    filename: `page-${i + 1}.jpg`,
    alt: `Page ${i + 1}`,
    messageId: 'm1',
    messageRole: 'assistant' as const,
    messageType: 'marking_annotated',
    pageIndex: i,
  }));

  beforeEach(() => {
    jest.useFakeTimers();
    Element.prototype.scrollIntoView = jest.fn();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('shows Page 14 immediately when clicking Page 13 then Page 14, and never calls scrollIntoView with block: "start"', () => {
    const onImageChange = jest.fn();
    const { container, getByText } = render(
      <ImageViewer
        images={images}
        initialImageIndex={12}
        onClose={jest.fn()}
        onImageChange={onImageChange}
      />
    );

    const listEl = container.querySelector('.thumbnail-list') as HTMLElement;
    jest.spyOn(listEl, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 800,
      left: 0,
      right: 120,
      width: 120,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => {},
    });

    // Click Page 13 (index 12) then Page 14 (index 13), both visible inside listRect
    const thumb13 = document.getElementById('thumb-btn-12')!;
    const thumb14 = document.getElementById('thumb-btn-13')!;
    jest.spyOn(thumb13, 'getBoundingClientRect').mockReturnValue({
      top: 200,
      bottom: 320,
      left: 0,
      right: 120,
      width: 120,
      height: 120,
      x: 0,
      y: 200,
      toJSON: () => {},
    });
    jest.spyOn(thumb14, 'getBoundingClientRect').mockReturnValue({
      top: 330,
      bottom: 450,
      left: 0,
      right: 120,
      width: 120,
      height: 120,
      x: 0,
      y: 330,
      toJSON: () => {},
    });

    fireEvent.click(thumb13);
    act(() => {
      jest.advanceTimersByTime(150);
    });
    fireEvent.click(thumb14);
    act(() => {
      jest.advanceTimersByTime(150);
    });

    expect(getByText('14 / 16')).toBeInTheDocument();
    expect(onImageChange).toHaveBeenLastCalledWith(13);
    // Visible clicked thumbnails must NOT scroll at all, and never with block: 'start'
    const calls = (Element.prototype.scrollIntoView as jest.Mock).mock.calls;
    for (const call of calls) {
      expect(call[0]?.block).not.toBe('start');
    }
    expect(calls).toHaveLength(0);
  });
});
